"""Versioned delivery policy and request contract (issue #696, AD1).

The shared JSON fixture is the contract both this module and the Orca
TypeScript validator must satisfy; the unit cases pin the checks the fixture
cannot express by itself (document reading and normalization boundaries).
"""

import json
import tempfile
import unittest
from pathlib import Path

import auto_evolve_delivery_policy as delivery

SWARM = Path(__file__).resolve().parents[2]
CONTRACT = SWARM / 'examples' / 'delivery-request-contract-v1.json'

VALID_REQUEST = {
    'schemaVersion': 1,
    'taskKey': 'example/project#12',
    'attemptId': 'attempt-1',
    'reviewedHead': 'a' * 40,
    'repo': 'example/project',
    'worktree': 'id:example/project::/srv/worktrees/issue-12',
    'target': {'remote': 'origin', 'branch': 'main'},
    'requested': ['createPr'],
    'agent': 'codex',
}

ENABLED_POLICY = {
    'schemaVersion': 1,
    'enabled': True,
    'target': {'repo': 'example/project', 'remote': 'origin', 'branch': 'main'},
    'allow': {'createPr': True},
}


def contract_cases():
    return json.loads(CONTRACT.read_text(encoding='utf-8'))['cases']


class DefaultPolicyTests(unittest.TestCase):
    def test_missing_document_or_member_keeps_manual(self):
        for document in (None, {}, {'projectPolicy': {'schemaVersion': 1}}):
            policy = delivery.from_document(document)
            self.assertFalse(policy['enabled'])
            self.assertEqual(policy['source'], 'default')
            self.assertEqual(set(policy['allow'].values()), {False})

    def test_legacy_configuration_cannot_start_a_delivery(self):
        decision = delivery.evaluate(None, VALID_REQUEST)
        self.assertEqual(decision, {'status': 'refused', 'code': 'delivery_disabled'})


class NormalizePolicyTests(unittest.TestCase):
    def test_defaults_are_closed(self):
        policy = delivery.normalize_policy({'schemaVersion': 1})
        self.assertEqual(policy['revision'], 0)
        self.assertEqual(policy['integration'], 'pr')
        self.assertEqual(policy['maxConcurrent'], 1)
        self.assertEqual(policy['maxRetries'], 2)
        self.assertEqual(policy['source'], 'deliveryPolicy')
        self.assertEqual(set(policy['allow'].values()), {False})

    def test_unknown_version_is_named(self):
        with self.assertRaises(delivery.DeliveryPolicyError) as caught:
            delivery.normalize_policy({'schemaVersion': 2})
        self.assertEqual(caught.exception.code, 'delivery_policy_unknown_version')

    def test_model_without_agent_is_invalid(self):
        with self.assertRaises(delivery.DeliveryPolicyError) as caught:
            delivery.normalize_policy({'schemaVersion': 1, 'model': 'gpt-5.3-codex'})
        self.assertEqual(caught.exception.code, 'delivery_policy_invalid')

    def test_unknown_allow_key_and_non_bool_flag_are_invalid(self):
        for allow in ({'mergeNow': True}, {'merge': 'yes'}):
            with self.assertRaises(delivery.DeliveryPolicyError) as caught:
                delivery.normalize_policy({'schemaVersion': 1, 'allow': allow})
            self.assertEqual(caught.exception.code, 'delivery_policy_invalid')

    def test_target_must_be_complete_and_concurrency_positive(self):
        for value in (
            {'schemaVersion': 1, 'target': {'repo': 'example/project'}},
            {'schemaVersion': 1, 'maxConcurrent': 0},
            {'schemaVersion': 1, 'maxRetries': -1},
            {'schemaVersion': 1, 'integration': 'direct-push'},
        ):
            with self.assertRaises(delivery.DeliveryPolicyError) as caught:
                delivery.normalize_policy(value)
            self.assertEqual(caught.exception.code, 'delivery_policy_invalid')


class MergeTrainPolicyTests(unittest.TestCase):
    """Issue #703 (AD8): the optional `mergeTrain` block, mirrored in TS."""

    MERGE_POLICY = {
        'schemaVersion': 1, 'enabled': True,
        'target': {'repo': 'example/project', 'remote': 'origin',
                   'branch': 'main'},
        'integration': 'pr',
        'allow': {'merge': True, 'createPr': True},
        'mergeTrain': {'plan': '/etc/peer-plan.json',
                       'stateDir': '/var/lib/merge-train',
                       'bearerFile': '/run/secrets/forgejo.token',
                       'scopePolicy': '/etc/scope.json'},
    }

    def test_absent_block_normalizes_to_none(self):
        self.assertIsNone(delivery.normalize_policy(ENABLED_POLICY)['mergeTrain'])
        self.assertIsNone(delivery.default_policy()['mergeTrain'])

    def test_valid_block_round_trips(self):
        policy = delivery.normalize_policy(self.MERGE_POLICY)
        self.assertEqual(policy['mergeTrain'], {
            'plan': '/etc/peer-plan.json',
            'stateDir': '/var/lib/merge-train',
            'bearerFile': '/run/secrets/forgejo.token',
            'scopePolicy': '/etc/scope.json'})
        self.assertIs(delivery.merge_train_block(policy),
                      policy['mergeTrain'])
        minimal = json.loads(json.dumps(self.MERGE_POLICY))
        minimal['mergeTrain'] = {'plan': '/p.json', 'stateDir': '/s'}
        self.assertEqual(delivery.normalize_policy(minimal)['mergeTrain'],
                         {'plan': '/p.json', 'stateDir': '/s'})

    def test_block_requires_pr_integration_and_both_grants(self):
        for mutate in (
                lambda p: p.update(integration='local-merge'),
                lambda p: p['allow'].update(merge=False),
                lambda p: p['allow'].update(createPr=False),
                lambda p: p.update(allow={})):
            policy = json.loads(json.dumps(self.MERGE_POLICY))
            mutate(policy)
            with self.assertRaises(delivery.DeliveryPolicyError) as caught:
                delivery.normalize_policy(policy)
            self.assertEqual(caught.exception.code,
                             'delivery_policy_invalid')

    def test_block_shape_is_validated(self):
        for block in ('/etc/peer-plan.json', {},
                      {'plan': '/p.json'},
                      {'plan': '', 'stateDir': '/s'}):
            policy = json.loads(json.dumps(self.MERGE_POLICY))
            policy['mergeTrain'] = block
            with self.assertRaises(delivery.DeliveryPolicyError) as caught:
                delivery.normalize_policy(policy)
            self.assertEqual(caught.exception.code,
                             'delivery_policy_invalid')

    def test_staged_predicate_needs_block_grants_and_merge_action(self):
        policy = delivery.normalize_policy(self.MERGE_POLICY)
        request = {'actions': ['commit', 'createPr', 'merge']}
        self.assertTrue(delivery.merge_train_staged(policy, request))
        for actions in (['commit', 'createPr'], [], None):
            self.assertFalse(
                delivery.merge_train_staged(policy, {'actions': actions}))
        self.assertFalse(delivery.merge_train_staged(
            policy, {'actions': 'merge'}))
        # A revoked grant or a removed block can never stage; normalize
        # refuses incoherent blocks, so simulate the post-normalize state the
        # live guard actually re-reads.
        normalized = delivery.normalize_policy(self.MERGE_POLICY)
        normalized['allow']['merge'] = False
        self.assertFalse(delivery.merge_train_staged(normalized, request))
        normalized = delivery.normalize_policy(self.MERGE_POLICY)
        normalized['mergeTrain'] = None
        self.assertFalse(delivery.merge_train_staged(normalized, request))
        self.assertFalse(delivery.merge_train_staged(None, request))


class ReadingTests(unittest.TestCase):
    def test_missing_file_is_the_manual_default(self):
        with tempfile.TemporaryDirectory() as root:
            self.assertFalse(delivery.load_file(Path(root) / 'absent.json')['enabled'])

    def test_first_document_declaring_delivery_policy_wins(self):
        with tempfile.TemporaryDirectory() as root:
            launch = Path(root) / 'launch.json'
            host = Path(root) / 'host.json'
            launch.write_text(json.dumps({'deliveryPolicy': {
                'schemaVersion': 1, 'enabled': True,
                'target': {'repo': 'example/project', 'remote': 'origin', 'branch': 'main'},
            }}), encoding='utf-8')
            host.write_text(json.dumps({'hostSettings': {'stateDir': root}}),
                            encoding='utf-8')
            policy = delivery.from_config_paths(host, launch)
            self.assertTrue(policy['enabled'])
            self.assertEqual(policy['target']['repo'], 'example/project')

    def test_documents_without_the_member_are_skipped(self):
        with tempfile.TemporaryDirectory() as root:
            plain = Path(root) / 'launch.json'
            plain.write_text(json.dumps({'projectPolicy': {'schemaVersion': 1}}),
                             encoding='utf-8')
            self.assertFalse(delivery.from_config_paths(plain)['enabled'])
            self.assertFalse(delivery.load_file(plain)['enabled'])


class StateDirPersistenceTests(unittest.TestCase):
    """AD2 (issue #697): `<stateDir>/delivery-policy.json` round-trips."""

    def test_save_round_trips_through_a_fresh_read(self):
        with tempfile.TemporaryDirectory() as root:
            policy = dict(
                ENABLED_POLICY, revision=3, agent='codex',
                model='gpt-5.3-codex',
                allow={'commit': True, 'createPr': True})
            path = delivery.save_for_state_dir(root, policy)
            self.assertEqual(path.name, delivery.STATE_POLICY_NAME)
            document = json.loads(path.read_text(encoding='utf-8'))
            self.assertEqual(set(document), {'deliveryPolicy'})
            loaded = delivery.for_state_dir(root)
            self.assertTrue(loaded['enabled'])
            self.assertEqual(loaded['revision'], 3)
            self.assertEqual(loaded['agent'], 'codex')
            self.assertEqual(loaded['model'], 'gpt-5.3-codex')
            self.assertEqual(loaded['target']['repo'], 'example/project')
            self.assertEqual(loaded['allow']['merge'], False)
            # A post-restart read resolves the same normalized policy.
            self.assertEqual(delivery.load_file(path), loaded)

    def test_missing_state_file_is_unconfigured_manual_default(self):
        with tempfile.TemporaryDirectory() as root:
            self.assertIsNone(delivery.configured_for_state_dir(root))
            policy = delivery.for_state_dir(root)
            self.assertFalse(policy['enabled'])
            self.assertEqual(policy['source'], 'default')

    def test_state_file_beats_fallback_config(self):
        with tempfile.TemporaryDirectory() as root:
            launch = Path(root) / 'launch.json'
            launch.write_text(json.dumps({'deliveryPolicy': {
                'schemaVersion': 1, 'enabled': False,
                'target': {'repo': 'example/project', 'remote': 'origin',
                           'branch': 'develop'}}}), encoding='utf-8')
            delivery.save_for_state_dir(root, dict(
                ENABLED_POLICY, target={'repo': 'example/project',
                                        'remote': 'origin', 'branch': 'main'}))
            policy = delivery.configured_for_state_dir(root, launch)
            self.assertEqual(policy['target']['branch'], 'main')
            self.assertTrue(policy['enabled'])

    def test_fallback_config_used_only_without_state_file(self):
        with tempfile.TemporaryDirectory() as root:
            state = Path(root) / 'state'
            launch = Path(root) / 'launch.json'
            launch.write_text(json.dumps({'deliveryPolicy': ENABLED_POLICY}),
                              encoding='utf-8')
            policy = delivery.for_state_dir(state, launch)
            self.assertTrue(policy['enabled'])
            self.assertEqual(policy['source'], 'deliveryPolicy')

    def test_for_host_requires_matching_state_dir_owner(self):
        with tempfile.TemporaryDirectory() as root:
            host = Path(root) / 'host.json'
            host.write_text(json.dumps({
                'stateDir': root, 'deliveryPolicy': ENABLED_POLICY}),
                encoding='utf-8')
            self.assertTrue(delivery.for_host(root, host)['enabled'])
            other = Path(root) / 'other'
            other.mkdir()
            self.assertIsNone(delivery.for_host(other, host))
            plain = Path(root) / 'plain.json'
            plain.write_text(json.dumps({'stateDir': root}), encoding='utf-8')
            self.assertIsNone(delivery.for_host(root, plain))

    def test_malformed_state_file_is_named_unreadable(self):
        with tempfile.TemporaryDirectory() as root:
            path = delivery.state_policy_path(root)
            path.write_text('{not json', encoding='utf-8')
            with self.assertRaises(delivery.DeliveryPolicyError) as caught:
                delivery.for_state_dir(root)
            self.assertEqual(caught.exception.code, 'delivery_policy_unreadable')
            with self.assertRaises(delivery.DeliveryPolicyError) as caught:
                delivery.configured_for_state_dir(root)
            self.assertEqual(caught.exception.code, 'delivery_policy_unreadable')

    def test_saving_enabled_never_enables_merge_close_or_archive(self):
        with tempfile.TemporaryDirectory() as root:
            delivery.save_for_state_dir(root, {
                'schemaVersion': 1, 'enabled': True,
                'target': {'repo': 'example/project', 'remote': 'origin',
                           'branch': 'main'},
                'allow': {'createPr': True}})
            policy = delivery.for_state_dir(root)
            for key in ('merge', 'closeIssue', 'archiveAfter', 'pushSource',
                        'commit'):
                self.assertIs(policy['allow'][key], False, key)
            decision = delivery.evaluate(policy, dict(
                VALID_REQUEST, requested=['createPr', 'merge']))
            self.assertEqual(decision,
                             {'status': 'refused', 'code': 'delivery_not_authorized'})


class EvaluateTests(unittest.TestCase):
    def test_ready_envelope_records_version_revision_source_and_scope(self):
        policy = dict(ENABLED_POLICY, revision=4,
                      allow={'commit': True, 'createPr': True})
        decision = delivery.evaluate(policy, VALID_REQUEST)
        self.assertEqual(decision['status'], 'ready')
        self.assertEqual(decision['policy'], {
            'version': 1,
            'revision': 4,
            'source': 'deliveryPolicy',
            'integration': 'pr',
            'allow': {
                'commit': True, 'pushSource': False, 'createPr': True,
                'merge': False, 'closeIssue': False, 'archiveAfter': False,
            },
        })
        self.assertEqual(decision['actions'], ['createPr'])

    def test_receipt_claims_cannot_authorize_merge(self):
        request = dict(VALID_REQUEST, requested=['createPr', 'merge'],
                       allowMerge=True, receipt={'allowMerge': True})
        self.assertEqual(delivery.evaluate(ENABLED_POLICY, request),
                         {'status': 'refused', 'code': 'delivery_not_authorized'})

    def test_reviewed_head_must_be_a_git_object_name(self):
        for head in ('a' * 39, 'z' * 40, ''):
            request = dict(VALID_REQUEST, reviewedHead=head)
            self.assertEqual(delivery.evaluate(ENABLED_POLICY, request),
                             {'status': 'refused', 'code': 'delivery_request_invalid'})

    def test_selector_without_an_absolute_path_is_invalid(self):
        for worktree in ('id:example/project::relative/path', 'id:example/project',
                         'example/project::/srv/worktrees/issue-12'):
            request = dict(VALID_REQUEST, worktree=worktree)
            self.assertEqual(delivery.evaluate(ENABLED_POLICY, request),
                             {'status': 'refused', 'code': 'delivery_worktree_invalid'})

    def test_duplicate_requested_actions_are_invalid(self):
        request = dict(VALID_REQUEST, requested=['createPr', 'createPr'])
        self.assertEqual(delivery.evaluate(ENABLED_POLICY, request),
                         {'status': 'refused', 'code': 'delivery_request_invalid'})

    def test_unknown_request_members_are_ignored_not_trusted(self):
        request = dict(VALID_REQUEST, extra={'merge': True}, allow={'merge': True})
        self.assertEqual(delivery.evaluate(ENABLED_POLICY, request)['status'], 'ready')


class SharedContractTests(unittest.TestCase):
    def test_fixture_covers_accept_and_every_refusal_family(self):
        cases = contract_cases()
        names = [case['name'] for case in cases]
        self.assertEqual(len(names), len(set(names)))
        self.assertGreaterEqual(len(cases), 15)
        self.assertTrue(any(case['expect'] == 'accept' for case in cases))
        codes = {case.get('code') for case in cases if case['expect'] == 'refuse'}
        self.assertEqual(codes, {
            'delivery_disabled', 'delivery_policy_unknown_version',
            'delivery_target_missing', 'delivery_unknown_version',
            'delivery_request_invalid', 'delivery_repo_mismatch',
            'delivery_worktree_invalid', 'delivery_worktree_mismatch',
            'delivery_target_mismatch', 'delivery_agent_mismatch',
            'delivery_model_agent_mismatch', 'delivery_model_mismatch',
            'delivery_not_authorized',
        })

    def test_every_case_matches_its_pinned_outcome(self):
        for case in contract_cases():
            with self.subTest(case=case['name']):
                decision = delivery.evaluate(case['policy'], case['request'])
                if case['expect'] == 'accept':
                    self.assertEqual(decision, case['result'])
                else:
                    self.assertEqual(decision,
                                     {'status': 'refused', 'code': case['code']})

    def test_fixture_is_sanitized(self):
        text = CONTRACT.read_text(encoding='utf-8')
        for marker in ('/Users/', '/home/', '/mnt/', 'BEGIN PRIVATE KEY'):
            self.assertNotIn(marker, text)
        self.assertNotIn('github.com/', text)


if __name__ == '__main__':
    unittest.main()
