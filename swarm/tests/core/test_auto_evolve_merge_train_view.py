"""Issue #717 (AD9) M1: read-only Merge Train projection over AD8 train state."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import auto_evolve_delivery_policy as delivery_policy
import auto_evolve_delivery_queue as delivery_queue
import auto_evolve_merge_train as merge_train
import auto_evolve_merge_train_view as view

TASK = 'a' * 64
NOW = 1_700_000_000_000


def _policy(state_dir, **overrides):
    raw = {
        'schemaVersion': 1,
        'enabled': True,
        'agent': 'codex',
        'model': 'gpt-5.3-codex',
        'target': {'repo': 'repo-test', 'remote': 'origin', 'branch': 'main'},
        'integration': 'pr',
        'allow': {'commit': True, 'pushSource': True, 'createPr': True,
                  'merge': True},
        'mergeTrain': {'plan': '/nonexistent/plan.json',
                       'stateDir': str(state_dir)},
    }
    raw.update(overrides)
    return delivery_policy.normalize_policy(raw)


class MergeTrainViewTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'root'
        self.root.mkdir()
        self.state = Path(self.temp.name) / 'train'
        self.state.mkdir()

    def write_status(self, **fields):
        status = {'schemaVersion': 1, 'kind': 'peer_merge_train_status',
                  'observedAt': NOW, 'mainBranch': 'main', 'mainSha': 'c' * 40,
                  'mergeTrain': {'batchSize': 12, 'maxSpeculativeBatches': 1,
                                 'verifierConcurrency': 4},
                  'pendingCount': 1, 'journalRecords': 3,
                  'lastOutcomes': {'merged': 5, 'conflicts': 1, 'failed': 0},
                  'batches': [], 'verifierPool': [
                      {'verifierId': 'verifier-1', 'healthy': True,
                       'inUse': False}]}
        status.update(fields)
        (self.state / 'integration-status.json').write_text(
            json.dumps(status), encoding='utf-8')

    def write_ledger(self, records):
        (self.state / 'integrator.jsonl').write_text(
            '\n'.join(json.dumps(r) for r in records) + '\n', encoding='utf-8')

    def test_no_merge_train_block_returns_none(self):
        raw = _policy(self.state)
        raw['mergeTrain'] = None
        self.assertIsNone(view.build_view(self.root, policy=raw))

    def test_missing_grants_return_none(self):
        # A hand-built/incoherent block (normalize_policy would reject it, but a
        # hand-edited or older doc can still reach here) never claims a train.
        block = {'integration': 'pr',
                 'allow': {'merge': False, 'createPr': True},
                 'target': {'branch': 'main'},
                 'mergeTrain': {'plan': '/x', 'stateDir': str(self.state)}}
        self.assertIsNone(view.build_view(self.root, policy=block))
        self.assertIsNone(view.build_view(
            self.root,
            policy=dict(block, integration='direct',
                        allow={'merge': True, 'createPr': True})))

    def test_projects_status_and_guardrails_without_paths(self):
        self.write_status()
        self.write_ledger([
            {'type': 'merge_ok', 'sourceSha': 'd' * 40, 'newMainSha': 'e' * 40,
             'stateDir': '/should/not/leak'},
            {'type': 'merge_conflict', 'sourceSha': 'f' * 40,
             'conflicts': ['swarm/x.py']},
        ])
        with mock.patch.object(merge_train, 'pending_candidates',
                               return_value=[{'taskKey': TASK,
                                              'requestKey': 'rk-1',
                                              'prIndex': 42,
                                              'prUrl': 'https://example/42',
                                              'sourceSha': 'd' * 40,
                                              'sourceBranch': 'b',
                                              'baseRef': 'main',
                                              'reviewedHead': 'd' * 40,
                                              'runId': 'auto-evolve'}]):
            projection = view.build_view(
                self.root, policy=_policy(self.state), repo='id:repo-test',
                at=NOW)
        self.assertTrue(projection['enabled'])
        self.assertEqual(projection['state'], 'running')
        self.assertEqual(projection['repo'], 'id:repo-test')
        self.assertEqual(projection['targetBranch'], 'main')
        self.assertEqual(projection['mainSha'], 'c' * 40)
        self.assertEqual(projection['metrics']['merged'], 5)
        self.assertEqual(projection['guardrails']['batchSize'], 12)
        self.assertEqual(projection['guardrails']['verifierConcurrency'], 4)
        self.assertEqual(projection['queue'][0]['prIndex'], 42)
        self.assertNotIn('runId', projection['queue'][0])
        self.assertEqual(projection['verifierPool'][0]['verifierId'],
                         'verifier-1')
        # Host paths never reach the renderer.
        blob = json.dumps(projection)
        self.assertNotIn(str(self.state), blob)
        self.assertNotIn('/should/not/leak', blob)
        self.assertNotIn('stateDir', blob)

    def test_isolated_scan_attaches_conflict_files(self):
        self.write_ledger([{'type': 'merge_conflict', 'sourceSha': 'f' * 40,
                            'conflicts': ['swarm/x.py']}])
        state = {'requestKey': 'rk-9', 'stage': 'blocked',
                 'request': {'reviewedHead': 'f' * 40,
                             'target': {'branch': 'main'}},
                 'detail': {'mergeTrain': {'sourceSha': 'f' * 40,
                                           'prIndex': 7}}}
        (self.root / 'ledger' / 'tasks' / TASK).mkdir(parents=True)
        with mock.patch.object(delivery_queue, 'delivery_state',
                               return_value=state), \
                mock.patch.object(delivery_queue, 'delivery_view',
                                  return_value={'lastError':
                                                {'code': 'merge_conflict'}}):
            projection = view.build_view(
                self.root, policy=_policy(self.state), repo='id:repo-test',
                at=NOW)
        self.assertEqual(len(projection['isolated']), 1)
        item = projection['isolated'][0]
        self.assertEqual(item['code'], 'merge_conflict')
        self.assertEqual(item['taskKey'], TASK)
        self.assertEqual(item['conflicts'], ['swarm/x.py'])

    def test_missing_state_dir_reports_error(self):
        raw = _policy(self.state)
        raw['mergeTrain'] = dict(raw['mergeTrain'], stateDir='')
        projection = view.build_view(self.root, policy=raw, repo='id:repo-test')
        self.assertEqual(projection['error'], 'merge_train_state_dir_missing')

    def test_disabled_but_queued_view_is_preserved(self):
        # A disabled train that still has queued PRs stays visible so the queue
        # can be drained; the view is marked disabled, not dropped.
        disabled = _policy(self.state, mergeTrain=None)
        with mock.patch.object(merge_train, 'pending_candidates',
                               return_value=[{'taskKey': TASK, 'prIndex': 9,
                                              'sourceSha': 'd' * 40,
                                              'baseRef': 'main'}]):
            projection = view.build_view(
                self.root, policy=disabled, repo='id:repo-test', at=NOW)
        self.assertIsNotNone(projection)
        self.assertFalse(projection['enabled'])
        self.assertEqual(projection['state'], 'disabled')
        self.assertEqual(len(projection['queue']), 1)

    def test_queue_and_isolated_filtered_by_target_branch(self):
        def state(root, key):
            branch = 'main' if key.startswith(('a', 'b')) else 'release'
            if key == 'b' * 64:
                return {'stage': 'blocked', 'request': {'target': {'branch': branch}},
                        'lastError': {'code': 'merge_conflict'}}
            return {'stage': 'pending_merge', 'request': {},
                    'detail': {'mergeTrain': {'prIndex': 1, 'sourceSha': 'd' * 40,
                                              'sourceBranch': 'fix', 'baseRef': branch}}}

        for key in [f'{i:064x}' for i in range(80)] + [TASK, 'b' * 64]:
            (self.root / 'ledger' / 'tasks' / key).mkdir(parents=True)
        with mock.patch.object(delivery_queue, 'delivery_state', state):
            projection = view.build_view(
                self.root, policy=_policy(self.state), repo='id:repo-test',
                at=NOW)
        self.assertEqual([item['taskKey'] for item in projection['queue']], [TASK])
        self.assertEqual([item['taskKey'] for item in projection['isolated']], ['b' * 64])


if __name__ == '__main__':
    unittest.main()
