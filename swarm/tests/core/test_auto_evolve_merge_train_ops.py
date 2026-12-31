"""Issue #717 (AD9) M3: controlled Merge Train operations (isolated fixtures)."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import auto_evolve_delivery_policy as delivery_policy
import auto_evolve_delivery_queue as delivery_queue
import auto_evolve_merge_train as merge_train_sync
import auto_evolve_merge_train_view as view
from peer_swarm.merge_train import MergeTrain

TASK = 'a' * 64
NOW = 1_700_000_000_000
MERGE_DETAIL = {'postId': 'p1', 'prIndex': 5, 'sourceSha': 'd' * 40,
                'sourceBranch': 'auto/5', 'baseRef': 'main',
                'requestKey': 'rk-1'}


def _plan():
    return {'integration': {
        'enabled': True, 'remoteUrl': 'dummy', 'mainBranch': 'main',
        'verifyCommand': ['true'], 'verifyTimeoutMs': 1000,
        'verifyLimits': {'cpuSeconds': 1, 'memoryBytes': 1024}}}


class QueueOpsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'root'
        self.task_dir = self.root / 'ledger' / 'tasks' / TASK
        (self.task_dir / 'events').mkdir(parents=True)

    def append(self, op, **fields):
        delivery_queue._append_queue(self.task_dir, op, dict(fields))

    def to_pending_merge(self):
        self.append('request', at=1000, requestKey='rk-1', origin='accepted',
                    acceptedAt=1000,
                    request={'taskKey': TASK, 'attemptId': 'a1',
                             'target': {'repo': 'repo-test', 'branch': 'main'},
                             'reviewedHead': 'd' * 40, 'actions': ['merge']})
        self.append('claim', at=2000, requestKey='rk-1', generation=1,
                    holder='h', opKey='k1', leaseExpiresAt=10 ** 12)
        for stage in ('running', 'verifying'):
            self.append('advance', at=2100, requestKey='rk-1', generation=1,
                        opKey='k1', stage=stage)
        self.append('advance', at=2200, requestKey='rk-1', generation=1,
                    opKey='k1', stage='pending_merge',
                    detail={'mergeTrain': MERGE_DETAIL})

    def state(self):
        return delivery_queue.delivery_state(self.root, TASK)

    def test_requeue_verification_is_verification_only(self):
        self.to_pending_merge()
        self.append('advance', at=3000, requestKey='rk-1', generation=1,
                    opKey='k1', stage='blocked', error='merge_conflict',
                    detail={'mergeTrain': MERGE_DETAIL})
        before = self.state()
        self.assertEqual(before['stage'], 'blocked')
        self.assertEqual(before['claims'], 1)
        result = delivery_queue.requeue_verification(
            self.root, TASK, expect={'requestKey': 'rk-1'}, at=4000)
        after = self.state()
        self.assertEqual(result['stage'], 'pending_merge')
        self.assertEqual(after['stage'], 'pending_merge')
        self.assertEqual(after['claims'], before['claims'])  # no new claim
        ops = [e.get('op') for e in
               delivery_queue.lifecycle._events(self.task_dir)
               if e.get('kind') == 'delivery-queue']
        self.assertNotIn('claim', ops[len(ops) - 1:])  # last op is advance
        self.assertEqual(ops[-1], 'advance')
        # A NEW postId means the train re-verifies instead of skipping the
        # already-journaled failed id (blocker: stale postId reuse).
        candidates = merge_train_sync.pending_candidates(self.root)
        self.assertEqual(len(candidates), 1)
        self.assertNotEqual(candidates[0]['postId'], 'p1')
        self.assertTrue(candidates[0]['postId'].startswith('p1:rerun:'))

    def test_requeue_refuses_stale_generation(self):
        self.to_pending_merge()
        self.append('advance', at=3000, requestKey='rk-1', generation=1,
                    opKey='k1', stage='blocked', error='merge_conflict')
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.requeue_verification(
                self.root, TASK,
                expect={'requestKey': 'rk-1', 'generation': 999}, at=4000)
        self.assertEqual(ctx.exception.code, 'delivery_generation_stale')

    def test_settle_journal_resolves_pending_merge_discrepancy(self):
        # A journaled conflict exists but the queue still shows pending_merge:
        # the non-publishing reconcile (settle_journal) resolves it.
        self.to_pending_merge()
        state_dir = Path(self.temp.name) / 'train'
        state_dir.mkdir(mode=0o700)
        (state_dir / 'integrator.jsonl').write_text(
            json.dumps({'type': 'merge_conflict', 'postId': 'p1',
                        'sourceSha': 'd' * 40, 'conflicts': ['x.py']}) + '\n',
            encoding='utf-8')
        policy = delivery_policy.normalize_policy({
            'schemaVersion': 1, 'enabled': True, 'agent': 'a', 'model': 'm',
            'target': {'repo': 'repo-test', 'remote': 'origin', 'branch': 'main'},
            'integration': 'pr',
            'allow': {'commit': True, 'pushSource': True, 'createPr': True,
                      'merge': True},
            'mergeTrain': {'plan': '/x', 'stateDir': str(state_dir)}})
        merge_train_sync.settle_journal(self.root, policy=policy, at=5000)
        state = self.state()
        self.assertEqual(state['stage'], 'blocked')
        self.assertEqual(state['lastError']['code'], 'merge_conflict')

    def test_requeue_refuses_non_isolation_block(self):
        self.to_pending_merge()
        self.append('advance', at=3000, requestKey='rk-1', generation=1,
                    opKey='k1', stage='blocked', error='launch_failed')
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.requeue_verification(self.root, TASK, at=4000)
        self.assertEqual(ctx.exception.code, 'delivery_not_verification_retryable')

    def test_cancel_delivery_blocks_pending_merge_then_refuses_stale(self):
        self.to_pending_merge()
        result = delivery_queue.cancel_delivery(self.root, TASK, at=4000)
        self.assertTrue(result['cancelled'])
        state = self.state()
        self.assertEqual(state['stage'], 'blocked')
        self.assertEqual(state['lastError']['code'], 'merge_train_removed')
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.cancel_delivery(self.root, TASK, at=4100)
        self.assertEqual(ctx.exception.code, 'delivery_not_pending_merge')

    def test_retire_candidate_removes_it_from_the_train_queue(self):
        state_dir = Path(self.temp.name) / 'train'
        state_dir.mkdir(mode=0o700)
        train = MergeTrain(str(state_dir), _plan(), None, [], pr_source=lambda: [])
        self.addCleanup(train.close)
        train._append('patch_summary_enqueued', postId='p1', sourceSha='e' * 40)
        live = [rec.get('postId') for rec in train._queue()[0]]
        self.assertIn('p1', live)
        self.assertTrue(view.retire_candidate(
            str(state_dir), {'postId': 'p1', 'sourceSha': 'e' * 40}, at=5000))
        live_after = [rec.get('postId') for rec in train._queue()[0]]
        self.assertNotIn('p1', live_after)
        records = (state_dir / 'integrator.jsonl').read_text().splitlines()
        types = [json.loads(line).get('type') for line in records if line.strip()]
        self.assertIn('merge_cancelled', types)


class PauseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.state = Path(self.temp.name) / 'train'
        self.state.mkdir(mode=0o700)
        self.train = MergeTrain(str(self.state), _plan(), None, [],
                                pr_source=lambda: [])
        self.addCleanup(self.train.close)

    def _tick(self, drain):
        with mock.patch.object(self.train, '_replenish_owned_pool_if_exhausted'), \
                mock.patch.object(self.train, '_ensure_worktree',
                                  return_value=self.state), \
                mock.patch.object(self.train, '_reconcile', return_value=1), \
                mock.patch.object(self.train, '_discover'), \
                mock.patch.object(self.train, '_discover_pr_sources'), \
                mock.patch.object(self.train, '_write_status'), \
                mock.patch.object(self.train, '_drain', drain):
            self.train.tick()

    def test_pause_marker_stops_publish_drains(self):
        view.set_paused(str(self.state), True, at=NOW)
        self._tick(drain=mock.Mock(
            side_effect=AssertionError('drain must not run while paused')))
        self.assertTrue(self.train.paused)
        view.set_paused(str(self.state), False, at=NOW)
        drain = mock.Mock()
        self._tick(drain=drain)
        self.assertFalse(self.train.paused)
        drain.assert_called_once()


if __name__ == '__main__':
    unittest.main()
