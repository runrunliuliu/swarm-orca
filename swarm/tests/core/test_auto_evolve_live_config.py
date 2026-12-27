"""Live discovery & issue-filing configuration contract (#341)."""

import copy
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import auto_evolve_cluster as cluster
import auto_evolve_efficiency_review as efficiency_review
import auto_evolve_issue_draft as draft
import auto_evolve_issue_publish as publish
import auto_evolve_issue_review as review
import auto_evolve_live_config as live_config

DAY = 24 * 60 * 60 * 1000
NOW = 1_800_000_000_000
OK_GITHUB = lambda repo: {'ok': True, 'labels': ['auto-discovered', 'needs-triage'],
                          'canWrite': True}


def snapshot_dirs(test):
    folder = tempfile.TemporaryDirectory()
    test.addCleanup(folder.cleanup)
    state = Path(folder.name).resolve() / 'state'
    state.mkdir()
    root = Path(folder.name).resolve() / 'sessions'
    root.mkdir()
    (root / 'session.jsonl').write_text('{}\n', encoding='utf-8')
    return state, root


def enable_live(path, at=NOW, **overrides):
    live = {
        'authorization': {
            'repo': 'example/project',
            'enabled': True,
            'kinds': {'failure': True, 'efficiency': True},
            'dailyCap': 2,
        },
        'reviewer': {'agent': 'codex', 'model': 'gpt-5', 'reasoningEffort': 'high'},
    }
    for key, value in overrides.items():
        if isinstance(value, dict) and isinstance(live.get(key), dict):
            live[key] = live_config.deep_merge(live[key], value)
        else:
            live[key] = value
    return live_config.execute(str(path), {'action': 'save', 'live': live}, at=at)


class FakeAdapter:
    def __init__(self):
        self.created = []
        self.by_marker = {}
        self._n = 0

    def find_by_marker(self, marker):
        return self.by_marker.get(marker)

    def create_issue(self, payload):
        self._n += 1
        self.created.append(payload)
        receipt = {'number': 100 + self._n,
                   'url': 'https://example.invalid/issues/%d' % (100 + self._n),
                   'labels': list(payload.get('labels') or [])}
        self.by_marker[payload['fingerprint']] = receipt
        return receipt


def admitted_group(signature='agent-not-running'):
    candidates = [{
        'kind': 'failure', 'outcome': 'confirmed_failure', 'taskKey': task,
        'attemptId': 'att-%s' % task[:8], 'mechanism': 'launch_command_ineffective',
        'location': 'auto-evolve.launch', 'signature': signature,
        'reproducibleOnBaseline': True, 'evidenceRefs': ['fixture:%s' % task[:8]],
    } for task in ('a' * 64, 'b' * 64)]
    return cluster.cluster_candidates(candidates)[0]


def review_context(group, baseline_sha='b' * 40):
    draft_doc = draft.build_draft(group)
    pass_record = {'verdict': 'PASS', 'draftDigest': draft_doc['draftDigest'],
                   'evidenceVersion': 'ev1', 'baselineSha': baseline_sha,
                   'reviewer': 'reviewer-1', 'revision': 0, 'at': 1}
    return draft_doc, pass_record


def run_reviewer_command(command, payload):
    completed = subprocess.run(command, input=json.dumps(payload), text=True,
                               capture_output=True, timeout=20)
    if completed.returncode != 0:
        raise AssertionError(completed.stderr)
    verdict = json.loads(completed.stdout)
    return review.validate_verdict(verdict)


class DefaultsAndPersistence(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name).resolve()
        self.path = self.dir / 'auto-evolve-host.json'
        self.state, self.sessions = snapshot_dirs(self)

    def write_host(self, document):
        self.path.write_text(json.dumps(document), encoding='utf-8')

    def test_defaults_match_the_339_live_contract(self):
        first = live_config.execute(str(self.path), {'action': 'snapshot'}, at=NOW,
                                    state_dirs=[str(self.state)])
        snap = first['snapshot']
        self.assertFalse(snap['configured'])
        live = snap['config']
        self.assertNotIn('publish', live)
        self.assertFalse(live['paused'])
        auth = live['authorization']
        self.assertEqual(auth['repo'], '')
        self.assertFalse(auth['enabled'])
        self.assertFalse(auth['paused'])
        self.assertIsNone(auth['authorizedAt'])
        self.assertIsNone(auth['expiresAt'])
        self.assertEqual(auth['dailyCap'], 2)
        self.assertEqual(auth['kinds'], {'failure': True, 'efficiency': True,
                                         'scheduler_fault': False})
        self.assertEqual(live['github']['repo'], '')
        self.assertEqual(live['sources']['allowedRepos'], [])
        self.assertEqual(set(live['sources']['sessionRoots']), set(live_config.SESSION_AGENTS))
        self.assertTrue(live['sources']['discoverSessions'])
        self.assertEqual(live['sources']['sessionScope'], 'repository')
        self.assertEqual(live['reviewer']['agent'], 'codex')
        self.assertIsNone(live['reviewer']['model'])
        self.assertEqual(live['reviewer']['reasoningEffort'], 'high')
        self.assertEqual(live['reviewer']['timeoutSeconds'], 300)
        self.assertEqual(live['reviewer']['rounds'], 2)
        self.assertEqual(live['reviewer']['maxRevisions'], 2)
        command = live['reviewer']['command']
        self.assertEqual(command, live_config.reviewer_command(live['reviewer']))
        self.assertIn('auto_evolve_reviewer_adapter.py', command[2])
        self.assertIsNone(live['goals']['judge'])
        self.assertNotIn('publish', live)
        new_costs = live['efficiency']['newCosts']
        self.assertEqual(new_costs['development'],
                         {'value': 30, 'unit': 'minutes', 'basis': 'estimate'})
        self.assertEqual(new_costs['maintenance'],
                         {'value': 5, 'unit': 'minutes', 'basis': 'estimate'})
        self.assertEqual(live['efficiency']['qualityRisk']['verificationPlan'], [])
        self.assertEqual(live['efficiency']['qualityRisk']['checks'], {
            'acceptanceCriteria': True, 'relatedRegression': True, 'noQualityDecline': True})
        self.assertFalse(self.path.exists())

    def test_first_enable_grants_ninety_days_and_snapshot_does_not_grant(self):
        saved = enable_live(self.path)
        snap = saved['snapshot']
        live = snap['config']
        self.assertTrue(live['authorization']['enabled'])
        self.assertEqual(live['authorization']['authorizedAt'], NOW)
        self.assertEqual(live['authorization']['expiresAt'], NOW + 90 * DAY)
        # Repo mirrors authorization.repo into github.repo and allowedRepos.
        self.assertEqual(live['github']['repo'], 'example/project')
        self.assertEqual(live['sources']['allowedRepos'], ['example/project'])
        self.assertTrue(live['reviewer']['command'])
        self.assertNotIn('publish', live)
        before = self.path.read_bytes()
        live_config.execute(str(self.path), {'action': 'snapshot'}, at=NOW + 5 * DAY,
                            state_dirs=[str(self.state)])
        self.assertEqual(self.path.read_bytes(), before)

    def test_goals_judge_is_optional_and_generated_command_is_trusted(self):
        saved = enable_live(self.path, goals={'judge': {
            'agent': 'codex', 'model': 'gpt-5', 'reasoningEffort': 'low',
            'timeoutSeconds': 45, 'maxIssues': 5, 'totalBudgetSeconds': 90,
            'command': ['rm', '-rf', '/'],
        }})
        judge = saved['snapshot']['config']['goals']['judge']
        self.assertEqual(judge['agent'], 'codex')
        self.assertEqual(judge['model'], 'gpt-5')
        self.assertEqual(judge['reasoningEffort'], 'low')
        self.assertEqual(judge['timeoutSeconds'], 45)
        self.assertEqual(judge['maxIssues'], 5)
        self.assertEqual(judge['totalBudgetSeconds'], 90)
        self.assertEqual(judge['command'], live_config.goal_judge_command(judge))
        self.assertIn('auto_evolve_goal_judge.py', judge['command'][2])
        self.assertIn('relevance', judge['command'])
        self.assertNotIn('rm', judge['command'])
        validation = live_config.validate_live(
            json.loads(self.path.read_text(encoding='utf-8')), NOW,
            state_dirs=[str(self.state)])
        checks = {check['id']: check['status'] for check in validation['checks']}
        self.assertEqual(checks['goals_judge'], 'ok')
        # Reset clears the optional judge back to None without touching unknown keys.
        reset = live_config.execute(str(self.path), {'action': 'reset'}, at=NOW + DAY)
        self.assertIsNone(reset['snapshot']['config']['goals']['judge'])

    def test_goals_judge_blocks_agents_the_adapter_does_not_support(self):
        enable_live(self.path, goals={'judge': {'agent': 'pi'}})
        validation = live_config.validate_live(
            json.loads(self.path.read_text(encoding='utf-8')), NOW,
            state_dirs=[str(self.state)])
        checks = {check['id']: check['status'] for check in validation['checks']}
        self.assertEqual(checks['goals_judge'], 'blocked')
        self.assertIn('goals_judge',
                      [blocker['id'] for blocker in validation['blockers']])

    def test_goals_judge_rejects_bad_metadata_and_trusts_default_fast_tier(self):
        saved = enable_live(self.path, goals={'judge': {'agent': 'agy'}})
        judge = saved['snapshot']['config']['goals']['judge']
        self.assertEqual(judge['agent'], 'agy')
        self.assertEqual(judge['reasoningEffort'], 'low')
        self.assertEqual(judge['timeoutSeconds'], 60)
        self.assertEqual(judge['maxIssues'], 20)
        self.assertEqual(judge['totalBudgetSeconds'], 180)
        for bad in ({'reasoningEffort': 'impossible'},
                    {'timeoutSeconds': 0},
                    {'maxIssues': 0},
                    {'totalBudgetSeconds': 0}):
            with self.subTest(bad=bad):
                with self.assertRaises(live_config.LiveConfigError):
                    live_config.execute(str(self.path), {
                        'action': 'save', 'live': {'goals': {'judge': bad}}}, at=NOW)

    def test_saving_unrelated_fields_never_extends_expiry_and_command_is_trusted(self):
        enable_live(self.path)
        expiry = NOW + 90 * DAY
        saved = live_config.execute(str(self.path), {
            'action': 'save',
            'live': {'reviewer': {'reasoningEffort': 'low', 'command': ['rm', '-rf', '/']},
                     'authorization': {'expiresAt': NOW + 999 * DAY,
                                       'authorizedAt': NOW + 500 * DAY}}},
            at=NOW + 10 * DAY)
        live = saved['snapshot']['config']
        self.assertEqual(live['authorization']['expiresAt'], expiry)
        self.assertEqual(live['authorization']['authorizedAt'], NOW)
        self.assertEqual(live['reviewer']['reasoningEffort'], 'low')
        self.assertNotIn('rm', live['reviewer']['command'])
        self.assertEqual(live['reviewer']['command'], live_config.reviewer_command(live['reviewer']))
        self.assertEqual(live['reviewer']['command'][2], str(live_config.REVIEWER_ADAPTER))

    def test_disabling_then_reopening_an_expired_grant_does_not_renew(self):
        enable_live(self.path)
        expiry = NOW + 90 * DAY
        # Turn it off before expiry, then back on after expiry.
        live_config.execute(str(self.path), {
            'action': 'save', 'live': {'authorization': {'enabled': False}}},
            at=NOW + DAY)
        reopened = live_config.execute(str(self.path), {
            'action': 'save', 'live': {'authorization': {'enabled': True}}},
            at=NOW + 91 * DAY)
        live = reopened['snapshot']['config']
        self.assertTrue(live['authorization']['enabled'])
        self.assertEqual(live['authorization']['expiresAt'], expiry)
        self.assertEqual(reopened['snapshot']['meta']['authorization']['state'], 'expired')
        # Saving while still expired also never grants.
        saved = live_config.execute(str(self.path), {
            'action': 'save', 'live': {'reviewer': {'reasoningEffort': 'medium'}}},
            at=NOW + 92 * DAY)
        self.assertEqual(saved['snapshot']['config']['authorization']['expiresAt'], expiry)
        renewed = live_config.execute(str(self.path), {'action': 'renew'},
                                      at=NOW + 92 * DAY)
        self.assertEqual(renewed['snapshot']['config']['authorization']['expiresAt'],
                         NOW + 182 * DAY)
        self.assertEqual(renewed['snapshot']['meta']['authorization']['state'], 'active')

    def test_reset_clears_authorization_but_keeps_roots_and_unknown_fields(self):
        document = {'privateNote': 'keep me', 'live': {
            'unknownLiveKey': {'a': 1},
            'authorization': {'repo': 'example/project', 'enabled': False,
                              'customAuth': 'kept'},
            'sources': {'sessionRoots': {
                'codex': ['~/codex-a', '~/codex-b'], 'claude': ['~/claude-a']},
                'allowedRepos': ['example/project', 'example/other'],
                'customSourceKey': 7},
            'efficiency': {'customEffKey': 'kept'},
        }}
        self.write_host(document)
        enabled = live_config.execute(str(self.path), {
            'action': 'save', 'live': {'authorization': {'enabled': True}}}, at=NOW)
        self.assertEqual(enabled['snapshot']['config']['authorization']['expiresAt'], NOW + 90 * DAY)
        reset = live_config.execute(str(self.path), {'action': 'reset'}, at=NOW + DAY)
        live = reset['snapshot']['config']
        self.assertFalse(live['authorization']['enabled'])
        self.assertIsNone(live['authorization']['expiresAt'])
        self.assertIsNone(live['authorization']['authorizedAt'])
        self.assertFalse(live['paused'])
        self.assertFalse(live['authorization']['paused'])
        self.assertEqual(live['sources']['sessionRoots'], {
            'codex': ['~/codex-a', '~/codex-b'], 'claude': ['~/claude-a'],
            'pi': [], 'codex-ark': [], 'trae': [], 'agy': [], 'devin': [], 'codebuddy': [],
        })
        self.assertEqual(live['sources']['allowedRepos'],
                         ['example/project', 'example/other'])
        self.assertEqual(live['sources']['customSourceKey'], 7)
        self.assertEqual(live['efficiency']['customEffKey'], 'kept')
        self.assertEqual(live['authorization']['customAuth'], 'kept')
        self.assertEqual(live['unknownLiveKey'], {'a': 1})
        self.assertEqual(reset['snapshot']['meta']['authorization']['state'], 'disabled')
        stored = json.loads(self.path.read_text(encoding='utf-8'))
        self.assertEqual(stored['privateNote'], 'keep me')

    def test_save_preserves_unknown_fields_other_host_config_and_roots(self):
        document = {
            'schemaVersion': 3,
            'repo': 'example/legacy',
            'privateNote': 'keep me',
            'live': {
                'unknownLiveKey': {'a': 1},
                'authorization': {'enabled': False, 'repo': 'example/project'},
                'github': {'customGithub': 'kept'},
                'reviewer': {'customReviewerKey': 'kept'},
                'sources': {'sessionRoots': {
                    'pi': ['~/pi-a'], 'codex': ['~/codex-a', '~/codex-b'],
                    'codex-ark': ['~/ark'], 'trae': ['~/trae'], 'agy': ['~/agy'],
                    'devin': ['~/devin'], 'custom': ['~/custom']}},
            }
        }
        self.write_host(document)
        saved = live_config.execute(str(self.path), {
            'action': 'save',
            'live': {'reviewer': {'agent': 'claude'}}}, at=NOW)
        self.assertTrue(saved['status'], 'ok')
        stored = json.loads(self.path.read_text(encoding='utf-8'))
        self.assertEqual(stored['privateNote'], 'keep me')
        self.assertEqual(stored['repo'], 'example/legacy')
        live = stored['live']
        self.assertEqual(live['unknownLiveKey'], {'a': 1})
        self.assertEqual(live['github']['customGithub'], 'kept')
        self.assertEqual(live['reviewer']['customReviewerKey'], 'kept')
        self.assertEqual(live['reviewer']['agent'], 'claude')
        self.assertEqual(live['sources']['sessionRoots'], {
            'pi': ['~/pi-a'], 'codex': ['~/codex-a', '~/codex-b'],
            'codex-ark': ['~/ark'], 'trae': ['~/trae'], 'agy': ['~/agy'],
            'devin': ['~/devin'], 'codebuddy': [], 'custom': ['~/custom'],
        })
        self.assertNotIn('publish', live)

    def test_auto_development_authorization_file_never_grants_publish(self):
        dev_auth = self.dir / 'plan-authorization.json'
        dev_auth.write_text(json.dumps({
            'enabled': True, 'expiresAt': NOW + 90 * DAY, 'permissions': ['develop']}),
            encoding='utf-8')
        self.write_host({'authorizationFile': str(dev_auth), 'live': {
            'authorization': {'repo': 'example/project', 'enabled': False}}})
        snap = live_config.execute(str(self.path), {'action': 'snapshot'}, at=NOW,
                                   state_dirs=[str(self.state)])['snapshot']
        self.assertEqual(snap['meta']['authorization']['state'], 'disabled')
        self.assertIsNone(snap['config']['authorization']['expiresAt'])
        self.assertIn('publish_disabled', live_config.publish_gate(
            snap['config'], 'failure', NOW)['reasons'])

    def test_pause_is_synchronized_between_top_level_and_authorization(self):
        enable_live(self.path)
        paused = live_config.execute(str(self.path), {'action': 'pause'}, at=NOW)
        live = paused['snapshot']['config']
        self.assertTrue(live['paused'])
        self.assertTrue(live['authorization']['paused'])
        self.assertEqual(paused['snapshot']['meta']['authorization']['state'], 'paused')
        self.assertIn('publish_paused',
                      live_config.publish_gate(live, 'failure', NOW)['reasons'])
        resumed = live_config.execute(str(self.path), {
            'action': 'save', 'live': {'authorization': {'paused': False}}}, at=NOW)
        self.assertFalse(resumed['snapshot']['config']['paused'])
        self.assertFalse(resumed['snapshot']['config']['authorization']['paused'])
        resumed = live_config.execute(str(self.path), {'action': 'resume'}, at=NOW)
        self.assertEqual(resumed['snapshot']['meta']['authorization']['state'], 'active')

    def test_validation_failure_does_not_corrupt_existing_config(self):
        self.write_host({'repo': 'example/project', 'live': {
            'authorization': {'repo': 'example/project'}}})
        before = self.path.read_bytes()
        with self.assertRaises(live_config.LiveConfigError) as caught:
            live_config.execute(str(self.path), {
                'action': 'save',
                'live': {'reviewer': {'reasoningEffort': 'impossible'}}}, at=NOW)
        self.assertEqual(caught.exception.code, 'live_reviewer_reasoning_invalid')
        self.assertEqual(self.path.read_bytes(), before)

    def test_forced_triage_labels_and_two_round_review_cannot_be_overridden(self):
        saved = live_config.execute(str(self.path), {
            'action': 'save',
            'live': {'authorization': {'repo': 'example/project'},
                     'reviewer': {'rounds': 5},
                     'triage': {'labels': ['pwned'], 'requireTriaged': False}}}, at=NOW)
        live = saved['snapshot']['config']
        self.assertEqual(live['reviewer']['rounds'], 2)
        with self.assertRaises(live_config.LiveConfigError):
            live_config.execute(str(self.path), {
                'action': 'save',
                'live': {'reviewer': {'maxRevisions': 3}}}, at=NOW)
        self.assertEqual(live['triage']['labels'], ['auto-discovered', 'needs-triage'])
        self.assertTrue(live['triage']['requireTriaged'])

    def test_multi_directory_roots_save_and_missing_roots_are_prompts(self):
        saved = live_config.execute(str(self.path), {
            'action': 'save',
            'live': {'authorization': {'repo': 'example/project'},
                     'sources': {'discoverSessions': False,
                                 'sessionScope': 'ledger',
                                 'sessionRoots': {
                                     'codex': [str(self.sessions) + '-a', str(self.sessions)],
                                     'trae': []}}}}, at=NOW)
        live = saved['snapshot']['config']
        self.assertFalse(live['sources']['discoverSessions'])
        self.assertEqual(live['sources']['sessionScope'], 'ledger')
        self.assertEqual(set(live['sources']['sessionRoots']), set(live_config.SESSION_AGENTS))
        status = {row['agent']: row for row in saved['snapshot']['meta']['sources']}
        self.assertEqual(status['codex']['status'], 'partial')
        self.assertEqual(status['codex']['sessionCount'], 1)
        self.assertEqual(status['codex']['missing'], [str(self.sessions) + '-a'])
        self.assertEqual(status['devin']['status'], 'unconfigured')

    def test_devin_default_root_targets_transcripts_and_ignores_relative_override(self):
        with mock.patch.dict(os.environ, {
                'DEVIN_HOME': 'relative/devin', 'XDG_DATA_HOME': '/tmp/xdg'}, clear=False):
            with mock.patch.object(os, 'name', 'posix'):
                self.assertEqual(
                    live_config._devin_session_roots(),
                    [os.path.join('/tmp/xdg', 'devin', 'cli', 'transcripts')])
        with mock.patch.dict(os.environ, {
                'DEVIN_HOME': '/opt/devin', 'XDG_DATA_HOME': '/tmp/xdg'}, clear=False):
            self.assertEqual(
                live_config._devin_session_roots(),
                [os.path.join('/opt/devin', 'transcripts')])

    def test_atomic_write_readback_refuses_symlink(self):
        target = self.dir / 'elsewhere.json'
        target.write_text('{}', encoding='utf-8')
        self.path.symlink_to(target)
        with self.assertRaises(live_config.LiveConfigError) as caught:
            live_config.execute(str(self.path), {
                'action': 'save', 'live': {'authorization': {'repo': 'example/project'}}},
                at=NOW)
        self.assertEqual(caught.exception.code, 'host_config_symlink_refused')
        self.assertEqual(target.read_text(encoding='utf-8'), '{}')

    def test_snapshot_meta_repo_resolution_priority_and_validation(self):
        cases = [
            (
                'live_authorization_wins',
                {
                    'repo': 'id:11111111-2222-3333-4444-555555555555',
                    'projectId': 'github:proj/repo',
                    'providerIdentity': {'provider': 'github', 'host': 'github.com',
                                         'owner': 'ident', 'repo': 'repo'},
                    'live': {'authorization': {'repo': 'live-owner/live-repo'}},
                },
                'live-owner/live-repo',
            ),
            (
                'provider_identity_over_project_id_and_selector',
                {
                    'repo': 'id:11111111-2222-3333-4444-555555555555',
                    'projectId': 'github:proj/repo',
                    'providerIdentity': {'provider': 'github', 'host': 'github.com',
                                         'owner': 'ident', 'repo': 'repo'},
                },
                'ident/repo',
            ),
            (
                'project_id_fallback_when_provider_identity_missing_or_incomplete',
                {
                    'repo': 'id:11111111-2222-3333-4444-555555555555',
                    'projectId': 'github:proj/repo',
                    'providerIdentity': {'provider': 'github', 'owner': 'only-owner'},
                },
                'proj/repo',
            ),
            (
                'host_repo_accepted_when_owner_slash_repo',
                {
                    'repo': 'legacy-owner/legacy-repo',
                    'projectId': 'project-test',
                },
                'legacy-owner/legacy-repo',
            ),
            (
                'invalid_host_repo_returns_empty_string',
                {
                    'repo': 'id:11111111-2222-3333-4444-555555555555',
                    'projectId': 'gitlab:other/repo',
                },
                '',
            ),
        ]
        for name, document, expected in cases:
            with self.subTest(name):
                self.write_host(document)
                snap = live_config.execute(str(self.path), {'action': 'snapshot'}, at=NOW,
                                           state_dirs=[str(self.state)])['snapshot']
                self.assertEqual(snap['meta']['repo'], expected)

    def test_save_enabled_using_meta_repo_from_selector_host_doc_succeeds(self):
        self.write_host({
            'schemaVersion': 1,
            'repo': 'id:11111111-2222-3333-4444-555555555555',
            'projectId': 'github:example/project',
            'providerIdentity': {'provider': 'github', 'host': 'github.com',
                                 'owner': 'example', 'repo': 'project'},
        })
        snap = live_config.execute(str(self.path), {'action': 'snapshot'}, at=NOW,
                                   state_dirs=[str(self.state)])['snapshot']
        self.assertEqual(snap['meta']['repo'], 'example/project')
        draft = copy.deepcopy(snap['config'])
        draft['authorization']['repo'] = snap['meta']['repo']
        draft['github']['repo'] = snap['meta']['repo']
        draft['authorization']['enabled'] = True
        saved = live_config.execute(str(self.path), {'action': 'save', 'live': draft},
                                    at=NOW, state_dirs=[str(self.state)])
        live = saved['snapshot']['config']
        self.assertTrue(live['authorization']['enabled'])
        self.assertEqual(live['authorization']['repo'], 'example/project')
        self.assertEqual(live['github']['repo'], 'example/project')
        self.assertEqual(live['sources']['allowedRepos'], ['example/project'])
        self.assertEqual(live['authorization']['authorizedAt'], NOW)
        self.assertEqual(live['authorization']['expiresAt'], NOW + 90 * DAY)


class GatesAndPolicy(unittest.TestCase):
    def test_paused_expired_and_kind_switches_block_publish(self):
        live = live_config.normalize_live({
            'authorization': {'repo': 'example/project', 'enabled': True,
                              'expiresAt': NOW + DAY,
                              'kinds': {'failure': True, 'efficiency': False}}})
        self.assertTrue(live_config.publish_gate(live, 'failure', NOW)['allowed'])
        self.assertEqual(live_config.publish_gate(live, 'efficiency', NOW)['reasons'],
                         ['kind_disabled'])
        self.assertFalse(live['authorization']['kinds']['scheduler_fault'])
        self.assertEqual(live_config.publish_gate(live, 'scheduler_fault', NOW)['reasons'],
                         ['kind_disabled'])
        self.assertIn('authorization_expired',
                      live_config.publish_gate(live, 'failure', NOW + 2 * DAY)['reasons'])
        paused = copy.deepcopy(live)
        paused['paused'] = True
        paused['authorization']['paused'] = True
        self.assertIn('publish_paused',
                      live_config.publish_gate(paused, 'failure', NOW)['reasons'])
        auth = live_config.live_authorization(paused, NOW)
        self.assertTrue(auth['paused'])
        self.assertFalse(auth['kinds']['efficiency'])

    def test_shared_quota_usage_reads_registry_day(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        state = Path(folder.name).resolve() / 'state'
        state.mkdir()
        registry_dir = state / 'issue-registry'
        registry_dir.mkdir()
        db = sqlite3.connect(str(registry_dir / 'state.sqlite3'))
        try:
            db.execute('CREATE TABLE daily(day TEXT PRIMARY KEY, count INTEGER)')
            db.execute('CREATE TABLE intents(intent_id TEXT, kind TEXT, status TEXT, day TEXT)')
            day = live_config._day(NOW)
            db.execute('INSERT INTO daily VALUES (?, 1)', (day,))
            db.execute('INSERT INTO intents VALUES (?, ?, ?, ?)',
                       ('i1', 'failure', 'published', day))
            db.commit()
        finally:
            db.close()
        usage = live_config.read_daily_usage([str(state)], NOW)
        self.assertEqual(usage['used'], 1)
        self.assertEqual(usage['failure'], 1)

    def test_efficiency_threshold_and_unknown_cost_not_zero(self):
        live = live_config.normalize_live({
            'efficiency': {'policy': {'floor': 30, 'unit': 'minutes'},
                           'newCosts': {
                               'development': {'value': 30, 'unit': 'minutes',
                                               'basis': 'estimate'},
                               'analysis': {'value': 5, 'unit': 'minutes',
                                            'basis': 'estimate'},
                               'review': {'value': 10, 'unit': 'minutes',
                                          'basis': 'estimate'},
                               'maintenance': {'value': 5, 'unit': 'minutes',
                                               'basis': 'estimate'}}}})
        self.assertEqual(live_config.gross_benefit_threshold(live), 80)
        self.assertEqual(live_config.efficiency_new_costs(live), live['efficiency']['newCosts'])
        candidate = {'avoidableCost': {'value': 80, 'unit': 'minutes'},
                     'expectedOccurrences': {'value': 1, 'unit': 'count'}}
        result = efficiency_review.estimate_net_benefit(
            candidate, live_config.efficiency_policy(live),
            new_costs=live_config.efficiency_new_costs(live))
        self.assertEqual(result['status'], 'computed')
        self.assertEqual(result['net'], 30)
        self.assertTrue(result['meetsFloor'])
        unknown = live_config.normalize_live({
            'efficiency': {'newCosts': {'development': 'unknown'}}})
        self.assertIsNone(live_config.gross_benefit_threshold(unknown))
        self.assertEqual(live_config.efficiency_new_costs(unknown)['development'], 'unknown')
        result = efficiency_review.estimate_net_benefit(
            candidate, live_config.efficiency_policy(unknown),
            new_costs=live_config.efficiency_new_costs(unknown))
        self.assertEqual(result['status'], 'unknown')
        self.assertIn('development', result['unknownCosts'])

    def test_publish_refuses_kind_disabled_from_live_authorization(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        state = Path(folder.name).resolve() / 'state'
        group = admitted_group()
        draft_doc, pass_record = review_context(group)
        live = live_config.normalize_live({
            'authorization': {'repo': 'example/project', 'enabled': True,
                              'expiresAt': NOW + DAY,
                              'kinds': {'failure': False, 'efficiency': True}}})
        publisher = publish.Publisher(state, clock=lambda: NOW,
                                      efficiency_gate=lambda **kw: {'publishable': True,
                                                                    'reasons': []})
        with self.assertRaises(publish.PublishRefused) as caught:
            publisher.publish(candidate=group, draft_document=draft_doc,
                              pass_record=pass_record,
                              authorization=live_config.live_authorization(live, NOW),
                              adapter=FakeAdapter(), evidence_version='ev1',
                              baseline_sha='b' * 40, kind='failure')
        self.assertEqual(caught.exception.code, 'kind_disabled')


class ValidationAndRuns(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name).resolve() / 'auto-evolve-host.json'
        self.state, self.sessions = snapshot_dirs(self)
        enable_live(self.path, authorization={'authorizedAt': NOW - DAY,
                                              'expiresAt': NOW + 30 * DAY})
        saved = live_config.execute(str(self.path), {
            'action': 'save',
            'live': {'efficiency': {
                'newCosts': {
                    'development': {'value': 30, 'unit': 'minutes', 'basis': 'estimate'},
                    'analysis': {'value': 5, 'unit': 'minutes', 'basis': 'estimate'},
                    'review': {'value': 10, 'unit': 'minutes', 'basis': 'estimate'},
                    'maintenance': {'value': 5, 'unit': 'minutes', 'basis': 'estimate'}},
                'qualityRisk': {
                    'verificationPlan': ['Run focused unit tests'],
                    'checks': {'acceptanceCriteria': True, 'relatedRegression': True,
                               'noQualityDecline': True}}},
                'sources': {'discoverSessions': False,
                            'sessionRoots': {
                                'codex': [str(self.sessions)],
                                'trae': [str(self.sessions) + '-missing']}}}},
            at=NOW)
        self.assertTrue(saved['status'], 'ok')

    def validate(self, **kwargs):
        return live_config.execute(str(self.path), {'action': 'validate'},
                                   at=NOW, state_dirs=[str(self.state)],
                                   github_probe=kwargs.get('probe', OK_GITHUB))

    def test_validate_response_includes_the_complete_snapshot(self):
        before = self.path.read_bytes()
        response = self.validate()
        self.assertEqual(response['status'], 'ok')
        self.assertIn('snapshot', response)
        snapshot = response['snapshot']
        self.assertTrue(snapshot['configured'])
        self.assertEqual(snapshot['config']['authorization']['repo'], 'example/project')
        self.assertIn('authorization', snapshot['meta'])
        self.assertIn('recent', snapshot)
        result = response['validation']
        self.assertTrue(result['ok'])
        ids = {check['id']: check['status'] for check in result['checks']}
        self.assertEqual(ids['authorization'], 'ok')
        self.assertEqual(ids['github'], 'ok')
        self.assertEqual(ids['efficiency'], 'ok')
        self.assertEqual(ids['quality'], 'ok')
        # Read-only: validation never mutates the host config.
        self.assertEqual(self.path.read_bytes(), before)
        bad = self.validate(probe=lambda repo: {'ok': True, 'labels': ['bug'],
                                                'canWrite': True})['validation']
        self.assertFalse(bad['ok'])
        self.assertIn('github', [blocker['id'] for blocker in bad['blockers']])

    def test_pause_and_resume_actions_block_and_restore(self):
        paused = live_config.execute(str(self.path), {'action': 'pause'}, at=NOW)
        self.assertTrue(paused['snapshot']['config']['paused'])
        self.assertTrue(paused['snapshot']['config']['authorization']['paused'])
        self.assertEqual(paused['snapshot']['meta']['authorization']['state'], 'paused')
        self.assertIn('publish_paused', live_config.publish_gate(
            paused['snapshot']['config'], 'failure', NOW)['reasons'])
        resumed = live_config.execute(str(self.path), {'action': 'resume'}, at=NOW)
        self.assertFalse(resumed['snapshot']['config']['paused'])
        self.assertEqual(resumed['snapshot']['meta']['authorization']['state'], 'active')

    def test_execute_refused_when_paused_and_never_calls_runner(self):
        live_config.execute(str(self.path), {'action': 'pause'}, at=NOW)
        calls = []
        result = live_config.execute(
            str(self.path),
            {'action': 'run', 'mode': 'execute', 'confirmed': True},
            at=NOW, state_dirs=[str(self.state)], github_probe=OK_GITHUB,
            runner=lambda **kwargs: calls.append(kwargs) or {'outcome': 'ok'})
        self.assertEqual(result['run']['outcome'], 'refused')
        self.assertIn('authorization', result['run']['refusalReasons'])
        self.assertEqual(calls, [])
        self.assertEqual(result['snapshot']['recent']['latest']['outcome'], 'refused')

    def test_execute_requires_confirmation_and_runs_when_all_gates_pass(self):
        with self.assertRaises(live_config.LiveConfigError) as caught:
            live_config.execute(str(self.path),
                                {'action': 'run', 'mode': 'execute'},
                                at=NOW, state_dirs=[str(self.state)],
                                github_probe=OK_GITHUB)
        self.assertEqual(caught.exception.code, 'confirmation_required')
        captured = {}

        def runner(**kwargs):
            captured.update(kwargs)
            return {'outcome': 'ok', 'canCreateIssues': True,
                    'agents': [{'agent': 'codex', 'sessions': 1, 'observedOnly': 0,
                                'ledgerLinked': 1, 'hits': 1, 'refusals': [],
                                'status': 'hits'}],
                    'issues': [{'number': 7, 'url': 'https://example.invalid/7'}]}

        result = live_config.execute(
            str(self.path), {'action': 'run', 'mode': 'execute', 'confirmed': True},
            at=NOW, state_dirs=[str(self.state)], github_probe=OK_GITHUB,
            runner=runner)
        run = result['run']
        self.assertEqual(run['outcome'], 'ok')
        self.assertEqual(run['issues'][0]['number'], 7)
        self.assertEqual(captured['mode'], 'execute')
        self.assertEqual(captured['live']['authorization']['repo'], 'example/project')
        self.assertEqual(result['snapshot']['recent']['latest']['runId'], run['runId'])

    def test_recent_runs_read_latest_json_runs_dir_and_ledger(self):
        live_dir = self.state / 'live'
        (live_dir / 'runs').mkdir(parents=True)
        (live_dir / 'latest.json').write_text(json.dumps({
            'runId': 'latest-1', 'at': NOW - 1000, 'mode': 'execute', 'outcome': 'ok',
            'agents': [], 'issues': []}), encoding='utf-8')
        (live_dir / 'runs' / '001.json').write_text(json.dumps({
            'runId': 'run-dir-1', 'at': NOW - 2000, 'mode': 'dry-run',
            'outcome': 'refused', 'refusalReasons': ['publish_paused'],
            'agents': [], 'issues': []}), encoding='utf-8')
        (live_dir / 'runs.jsonl').write_text(json.dumps({
            'runId': 'ledger-1', 'at': NOW - 3000, 'mode': 'dry-run',
            'outcome': 'failed', 'failureReason': 'runner_unavailable',
            'agents': [], 'issues': []}) + '\n', encoding='utf-8')
        runs = live_config.read_recent_runs([str(self.state)])
        self.assertEqual([run['runId'] for run in runs],
                         ['latest-1', 'run-dir-1', 'ledger-1'])
        self.assertEqual(runs[1]['refusalReasons'], ['publish_paused'])
        # latest.json overlaps the append-only record: deduped by runId.
        live_config.append_run_record([str(self.state)], runs[0])
        deduped = live_config.read_recent_runs([str(self.state)])
        self.assertEqual([run['runId'] for run in deduped].count('latest-1'), 1)

    def test_dry_run_without_runner_is_honest_execution_failure(self):
        with mock.patch.dict(sys.modules, {'auto_evolve_live': None}):
            result = live_config.execute(
                str(self.path), {'action': 'run', 'mode': 'dry-run'},
                at=NOW, state_dirs=[str(self.state)], github_probe=OK_GITHUB)
        self.assertEqual(result['run']['outcome'], 'failed')
        self.assertEqual(result['run']['failureReason'], 'live_runner_unavailable')
        self.assertFalse(result['snapshot']['recent']['latest']['canCreateIssues'])

    def test_run_prefers_auto_evolve_live_module(self):
        calls = []

        def fake_run_once(**kwargs):
            calls.append(kwargs)
            return {'outcome': 'ok', 'agents': [], 'issues': []}

        fake_module = type(sys)('auto_evolve_live')
        fake_module.run_once = fake_run_once
        with mock.patch.dict(sys.modules, {'auto_evolve_live': fake_module}):
            result = live_config.execute(
                str(self.path), {'action': 'run', 'mode': 'dry-run'},
                at=NOW, state_dirs=[str(self.state)], github_probe=OK_GITHUB)
        self.assertEqual(result['run']['outcome'], 'ok')
        self.assertEqual(calls[0]['mode'], 'dry-run')

    def test_run_uses_real_auto_evolve_live_entry_and_records_recent(self):
        document = json.loads(self.path.read_text(encoding='utf-8'))
        document.update({
            'schemaVersion': 1,
            'stateDir': str(self.state),
            'repo': 'id:repo-1',
            'projectId': 'github:example/project',
            'providerIdentity': {'provider': 'github', 'host': 'github.com',
                                 'owner': 'example', 'repo': 'project'},
            'defaultBaseBranch': 'main',
        })
        self.path.write_text(json.dumps(document), encoding='utf-8')
        result = live_config.execute(
            str(self.path), {'action': 'run', 'mode': 'dry-run'},
            at=NOW, state_dirs=[str(self.state)], github_probe=OK_GITHUB)
        run = result['run']
        self.assertEqual(run['outcome'], 'ok')
        self.assertEqual(run['mode'], 'dry-run')
        self.assertFalse(run['canCreateIssues'])
        self.assertEqual(run['targetRepo'], 'example/project')
        latest = result['snapshot']['recent']['latest']
        self.assertEqual(latest['runId'], run['runId'])
        self.assertEqual([item['runId'] for item in result['snapshot']['recent']['runs']],
                         [run['runId']])
        self.assertTrue((self.state / 'live' / 'runs.jsonl').is_file())

    def test_disabled_kind_switch_blocks_that_kind_but_not_the_other(self):
        saved = live_config.execute(str(self.path), {
            'action': 'save',
            'live': {'authorization': {'kinds': {'failure': True, 'efficiency': False}}}},
            at=NOW)
        live = saved['snapshot']['config']
        self.assertTrue(live_config.publish_gate(live, 'failure', NOW)['allowed'])
        self.assertEqual(live_config.publish_gate(live, 'efficiency', NOW)['reasons'],
                         ['kind_disabled'])


class ExecutionSideContract(unittest.TestCase):
    """End-to-end: the on-disk live node feeds Publisher / estimate_net_benefit /
    publish_gate directly, covering the six #341 acceptance scenarios."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name).resolve() / 'auto-evolve-host.json'
        self.state = Path(folder.name).resolve() / 'state'
        self.state.mkdir()
        self.adapter = FakeAdapter()
        self.group = admitted_group()
        self.draft_doc, self.pass_record = review_context(self.group)

    def saved_live(self, at=NOW):
        document = json.loads(self.path.read_text(encoding='utf-8'))
        return live_config.normalize_live(document['live']), document

    def publisher(self, at=NOW):
        return publish.Publisher(self.state, clock=lambda: at,
                                 efficiency_gate=lambda **kw: {'publishable': True,
                                                               'reasons': []})

    def publish(self, group=None, draft_doc=None, pass_record=None, kind='failure'):
        group = group or self.group
        draft_doc = draft_doc or self.draft_doc
        pass_record = pass_record or self.pass_record
        live, _ = self.saved_live()
        return self.publisher().publish(
            candidate=group, draft_document=draft_doc, pass_record=pass_record,
            authorization=live_config.live_authorization(live, NOW),
            adapter=self.adapter, evidence_version='ev1',
            baseline_sha='b' * 40, kind=kind)

    def test_1_paused_live_node_refuses_publisher_and_gate(self):
        enable_live(self.path)
        live_config.execute(str(self.path), {'action': 'pause'}, at=NOW)
        live, _ = self.saved_live()
        gate = live_config.publish_gate(live, 'failure', NOW)
        self.assertFalse(gate['allowed'])
        self.assertIn('publish_paused', gate['reasons'])
        with self.assertRaises(publish.PublishRefused) as caught:
            self.publish()
        self.assertEqual(caught.exception.code, 'authorization_disabled')
        self.assertEqual(self.adapter.created, [])

    def test_2_expired_live_node_refuses_publisher_and_gate(self):
        enable_live(self.path, at=NOW - 100 * DAY)
        live, _ = self.saved_live()
        gate = live_config.publish_gate(live, 'failure', NOW)
        self.assertIn('authorization_expired', gate['reasons'])
        with self.assertRaises(publish.PublishRefused) as caught:
            self.publish()
        self.assertEqual(caught.exception.code, 'authorization_disabled')
        self.assertEqual(self.adapter.created, [])

    def test_3_disabled_kind_switch_refuses_publisher_and_gate(self):
        enable_live(self.path)
        live_config.execute(str(self.path), {
            'action': 'save',
            'live': {'authorization': {'kinds': {'failure': False}}}}, at=NOW)
        live, _ = self.saved_live()
        self.assertIn('kind_disabled', live_config.publish_gate(live, 'failure', NOW)['reasons'])
        with self.assertRaises(publish.PublishRefused) as caught:
            self.publish()
        self.assertEqual(caught.exception.code, 'kind_disabled')
        self.assertEqual(self.adapter.created, [])

    def test_4_shared_daily_cap_is_enforced_by_publisher(self):
        enable_live(self.path, authorization={'dailyCap': 1})
        first = self.publish()
        self.assertEqual(first['action'], 'published')
        self.assertEqual(self.adapter.created[0]['labels'],
                         ['auto-discovered', 'needs-triage'])
        second_group = admitted_group(signature='second-root-cause')
        second_draft, second_pass = review_context(second_group)
        with self.assertRaises(publish.PublishRefused) as caught:
            self.publish(group=second_group, draft_doc=second_draft,
                         pass_record=second_pass)
        self.assertEqual(caught.exception.code, 'daily_cap_reached')
        live, _ = self.saved_live()
        usage = live_config.read_daily_usage([str(self.state)], NOW)
        self.assertEqual(usage['used'], 1)
        self.assertEqual(live['authorization']['dailyCap'], 1)

    def test_5_review_failure_and_two_round_binding_refusal(self):
        enable_live(self.path)
        live, document = self.saved_live()
        command = document['live']['reviewer']['command']
        # Round 1 valid bundle through the trusted adapter yields a validated
        # non-PASS verdict; ReviewSession sends it to manual_pending.
        session = review.ReviewSession(
            self.state / 'reviews', 'fp-review', drafter='drafter-1',
            reviewer='codex', resolver=lambda ref: 'd' * 64, clock=lambda: 1)
        session.bind_reviewer(lambda bundle: run_reviewer_command(command, bundle))
        round1 = session.round1({'taskRequirement': 'verify candidate',
                                 'evidence': [{'ref': 'fixture:1', 'digest': 'd' * 64}]})
        self.assertEqual(round1['status'], 'manual_pending')
        self.assertEqual(round1['reason'], 'round1_unknown')
        # Round 2 binding failure is rejected by the adapter itself.
        tampered = run_reviewer_command(command, {
            'draft': {'title': 'x'}, 'draftDigest': 'd1', 'evidenceVersion': 'ev1',
            'round1Verdict': {'verdict': 'PASS'}})
        self.assertEqual(tampered['verdict'], 'UNKNOWN')
        self.assertEqual(tampered['findings'][0]['status'], 'violated')
        self.assertIn('baselineSha', tampered['findings'][0]['reason'])
        # A mismatched PASS record is refused by Publisher with the saved live node.
        wrong_binding = dict(self.pass_record, baselineSha='c' * 40)
        with self.assertRaises(publish.PublishRefused) as caught:
            self.publish(pass_record=wrong_binding)
        self.assertEqual(caught.exception.code, 'pass_baseline_mismatch')

    def test_6_net_benefit_floor_and_unknown_cost_refuse_publish(self):
        enable_live(self.path)
        live_config.execute(str(self.path), {
            'action': 'save',
            'live': {'efficiency': {
                'policy': {'version': '1', 'period': '7d', 'primaryMetric': 'time',
                           'unit': 'minutes', 'floor': 30},
                'newCosts': {
                    'development': {'value': 30, 'unit': 'minutes', 'basis': 'estimate'},
                    'analysis': {'value': 5, 'unit': 'minutes', 'basis': 'estimate'},
                    'review': {'value': 10, 'unit': 'minutes', 'basis': 'estimate'},
                    'maintenance': {'value': 5, 'unit': 'minutes', 'basis': 'estimate'}},
                'qualityRisk': {
                    'verificationPlan': ['Run focused regression tests'],
                    'checks': {'acceptanceCriteria': True, 'relatedRegression': True,
                               'noQualityDecline': True}}}}}, at=NOW)
        live, _ = self.saved_live()
        policy = live_config.efficiency_policy(live)
        costs = live_config.efficiency_new_costs(live)
        quality = live_config.efficiency_quality_risk(live)
        admission = {'admitted': True, 'reasons': []}
        pass_record = {'verdict': 'PASS', 'draftDigest': 'd1',
                       'evidenceVersion': 'ev1', 'baselineSha': 'b' * 40}
        # Below threshold: 70 - 50 = 20 < floor 30.
        low = {'avoidableCost': {'value': 70, 'unit': 'minutes'},
               'expectedOccurrences': {'value': 1, 'unit': 'count'}}
        low_net = efficiency_review.estimate_net_benefit(low, policy, new_costs=costs)
        self.assertEqual(low_net['net'], 20)
        self.assertFalse(low_net['meetsFloor'])
        gate = efficiency_review.publish_gate(
            policy=policy, net_benefit=low_net, quality_risk=quality,
            admission=admission, pass_record=pass_record, draft_digest='d1',
            evidence_version='ev1', baseline_sha='b' * 40)
        self.assertFalse(gate['publishable'])
        self.assertIn('net_benefit_below_floor', gate['reasons'])
        # At threshold: 80 - 50 = 30 >= floor 30 -> gates pass.
        ok = {'avoidableCost': {'value': 80, 'unit': 'minutes'},
              'expectedOccurrences': {'value': 1, 'unit': 'count'}}
        ok_net = efficiency_review.estimate_net_benefit(ok, policy, new_costs=costs)
        self.assertEqual(ok_net['net'], 30)
        gate = efficiency_review.publish_gate(
            policy=policy, net_benefit=ok_net, quality_risk=quality,
            admission=admission, pass_record=pass_record, draft_digest='d1',
            evidence_version='ev1', baseline_sha='b' * 40)
        self.assertTrue(gate['publishable'], gate['reasons'])
        # Unknown cost is not zero: net is unknown and publish_gate refuses.
        live_config.execute(str(self.path), {
            'action': 'save',
            'live': {'efficiency': {'newCosts': {'development': 'unknown'}}}}, at=NOW)
        live, stored = self.saved_live()
        self.assertEqual(stored['live']['efficiency']['newCosts']['development'], 'unknown')
        unknown_net = efficiency_review.estimate_net_benefit(
            ok, live_config.efficiency_policy(live),
            new_costs=live_config.efficiency_new_costs(live))
        self.assertEqual(unknown_net['status'], 'unknown')
        self.assertIsNone(unknown_net['net'])
        gate = efficiency_review.publish_gate(
            policy=live_config.efficiency_policy(live), net_benefit=unknown_net,
            quality_risk=live_config.efficiency_quality_risk(live),
            admission=admission, pass_record=pass_record, draft_digest='d1',
            evidence_version='ev1', baseline_sha='b' * 40)
        self.assertFalse(gate['publishable'])
        self.assertIn('net_benefit_unknown', gate['reasons'])


if __name__ == '__main__':
    unittest.main()
