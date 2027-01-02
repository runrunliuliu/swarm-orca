"""Issue #698 AD3: persistent delivery queue, watermark, mutex claim, generations."""

import json
import unittest
from pathlib import Path
from unittest import mock

import auto_evolve_delivery_policy as delivery_policy
import auto_evolve_delivery_queue as delivery_queue
import auto_evolve_lifecycle as lifecycle
from auto_evolve_fixture import LifecycleCase, delivered_attempt


def policy_doc(**overrides):
    doc = {
        'schemaVersion': 1, 'revision': 1, 'enabled': True,
        'agent': 'pi', 'model': 'model',
        'target': {'repo': 'repo-test', 'remote': 'origin', 'branch': 'main'},
        'integration': 'pr',
        'allow': {key: False for key in delivery_policy.ALLOW_KEYS},
        'maxConcurrent': 1, 'maxRetries': 2,
    }
    doc['allow'].update({'commit': True, 'pushSource': True, 'createPr': True})
    doc.update(overrides)
    return doc


POLICY = policy_doc()


def delivered_history(root):
    """Sort 80 terminal requests ahead of the fixture's hashed task keys."""
    for i in range(80):
        path = root / 'ledger' / 'tasks' / f'{i:064x}'
        (path / 'events').mkdir(parents=True)
        delivery_queue._append_queue(path, 'request', {
            'requestKey': 'old', 'request': {'attemptId': 'old'}, 'at': 1})
        delivery_queue._append_queue(path, 'complete', {
            'requestKey': 'old', 'generation': 0, 'at': 2,
            'outcome': {'state': 'delivered'}})


class QueueCase(LifecycleCase):
    def enable(self, doc=None):
        (self.root / 'delivery-policy.json').write_text(
            json.dumps({'deliveryPolicy': doc or POLICY}))

    def accepted(self, attempt='attempt-1', issue=123, at=None):
        return delivered_attempt(self.root, issue=issue, attempt=attempt,
                                 merged=None, at=at)

    def state(self, ref):
        return delivery_queue.delivery_state(self.root, ref['taskKey'])

    def queue_events(self, ref):
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        return [event for event in lifecycle._events(task_dir)
                if event.get('kind') == 'delivery-queue']

    def ops(self, ref):
        return [event.get('op') for event in self.queue_events(ref)]


class SyncTests(QueueCase):
    def test_disabled_policy_sync_is_read_only(self):
        ref = self.accepted(at=2000)
        before = sorted(p.name for p in
                        (self.root / 'ledger' / 'tasks' / ref['taskKey']
                         / 'events').iterdir())
        result = delivery_queue.sync_task(self.root, ref['taskKey'], at=3000)
        self.assertFalse(result['enabled'])
        self.assertIsNone(result['deliveryQueue'])
        self.assertFalse((self.root / 'delivery-queue').exists())
        after = sorted(p.name for p in
                       (self.root / 'ledger' / 'tasks' / ref['taskKey']
                        / 'events').iterdir())
        self.assertEqual(before, after)
        report = lifecycle.status(self.root, ref['taskKey'])
        self.assertIsNone(report['deliveryQueue'])

    def test_sweep_backfill_after_enable_is_pending_and_deduped(self):
        ref = self.accepted(at=2000)
        self.enable()
        # Watermark observed at 1000, acceptance at 2000: a live request.
        result = delivery_queue.sync_pending(
            self.root, policy=POLICY, at=1000, holder='tick:rt')
        self.assertEqual(result['queued'], [ref['taskKey']])
        self.assertEqual(result['claimed'][0]['taskKey'], ref['taskKey'])
        state = self.state(ref)
        self.assertEqual((state['stage'], state['origin'], state['generation']),
                         ('claimed', 'accepted', 1))
        # A second sweep neither re-queues nor re-claims: one request, one claim.
        again = delivery_queue.sync_pending(
            self.root, policy=POLICY, at=2000, holder='tick:rt')
        self.assertEqual(again['queued'], [])
        self.assertEqual(again['claimed'], [])
        self.assertEqual(self.ops(ref).count('request'), 1)
        self.assertEqual(self.ops(ref).count('claim'), 1)

    def test_acceptance_before_enable_is_backlog_until_promoted(self):
        ref = self.accepted(at=2000)
        self.enable()
        # Watermark at 3000 is after the acceptance: historical backlog.
        result = delivery_queue.sync_pending(
            self.root, policy=POLICY, at=3000, claim=False)
        self.assertEqual(result['queued'], [ref['taskKey']])
        state = self.state(ref)
        self.assertEqual((state['stage'], state['origin']), ('backlog', 'backlog'))
        swept = delivery_queue.sync_pending(
            self.root, policy=POLICY, at=4000, holder='tick:rt')
        self.assertEqual(swept['claimed'], [])
        self.assertEqual(self.state(ref)['stage'], 'backlog')
        promoted = delivery_queue.promote_delivery(self.root, ref['taskKey'],
                                                   at=5000)
        self.assertTrue(promoted['promoted'])
        self.assertEqual(self.state(ref)['stage'], 'pending')
        swept = delivery_queue.sync_pending(
            self.root, policy=POLICY, at=6000, holder='tick:rt')
        self.assertEqual(swept['claimed'][0]['taskKey'], ref['taskKey'])

    def test_listener_enqueues_acceptance_after_watermark(self):
        self.enable()
        delivery_queue.sync_pending(self.root, policy=POLICY, at=1000)
        ref = self.accepted(at=2000)
        state = self.state(ref)
        self.assertEqual((state['stage'], state['origin']), ('pending', 'accepted'))
        self.assertEqual(self.ops(ref), ['request'])

    def test_merged_delivery_fact_resolves_request(self):
        ref = self.accepted(at=2000)
        self.enable()
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=POLICY, at=1000)
        self.assertEqual(self.state(ref)['stage'], 'pending')
        head = self.state(ref)['request']['reviewedHead']
        lifecycle.record_task_record(self.root, ref['taskKey'], {
            'recordType': 'delivery', 'merged': True, 'headSha': head,
            'commit': 'd' * 40, 'sourceAttemptId': 'attempt-1'})
        delivered_history(self.root)
        result = delivery_queue.sync_pending(
            self.root, policy=POLICY, at=4000, claim=False)
        self.assertEqual(result['resolved'], [ref['taskKey']])
        state = self.state(ref)
        self.assertEqual(state['stage'], 'merged')
        self.assertEqual(state['resolved']['commit'], 'd' * 40)
        # Issue #700 AD5: a proven merge is no longer terminal — it is owed a
        # closeout, so the claim succeeds as a post-merge claim rather than
        # being refused as already resolved.
        claim = delivery_queue.claim_delivery(self.root, ref['taskKey'],
                                              holder='tick:rt', at=5000)
        self.assertTrue(claim['claimed'])
        self.assertTrue(claim['postMerge'])
        self.assertEqual(claim['fromStage'], 'merged')
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.claim_for_launch(self.root, ref['taskKey'],
                                            holder='manual:op', at=5001,
                                            policy=POLICY)
        self.assertEqual(ctx.exception.code, 'delivery_already_merged')

    def test_repo_mismatch_is_refused_without_request(self):
        ref = self.accepted(at=2000)
        policy = dict(POLICY, target={'repo': 'other-repo', 'remote': 'origin',
                                      'branch': 'main'})
        result = delivery_queue.sync_task(self.root, ref['taskKey'],
                                          policy=policy, at=1000)
        self.assertEqual(result['reason'], 'delivery_repo_mismatch')
        self.assertIsNone(
            delivery_queue.delivery_state(self.root, ref['taskKey']))
        self.assertFalse(self.queue_events(ref))

    def test_disabled_gap_acceptance_is_backlog_after_reenable(self):
        ref = self.accepted(at=2000)
        self.enable()
        delivery_queue.sync_pending(self.root, policy=POLICY, at=1000)
        # Policy off: the disabled edge is stamped, enabledAt preserved.
        self.enable(dict(POLICY, enabled=False))
        delivery_queue.sync_task(self.root, ref['taskKey'], at=1500)
        watermark = json.loads(
            (self.root / 'delivery-queue' / 'state.json').read_text())
        self.assertEqual((watermark['enabled'], watermark['enabledAt']),
                         (False, 1000))
        # An acceptance during the disabled gap enqueues nothing.
        gap = self.accepted(issue=124, at=2500)
        self.assertIsNone(
            delivery_queue.delivery_state(self.root, gap['taskKey']))
        # Re-enable moves the edge past the gap: the gap acceptance is backlog.
        self.enable()
        swept = delivery_queue.sync_pending(
            self.root, policy=POLICY, at=4000, claim=False)
        self.assertIn(gap['taskKey'], swept['queued'])
        self.assertEqual(
            self.state(gap)['stage'], 'backlog')

    def test_newer_attempt_supersedes_pending_request(self):
        ref = self.accepted(at=2000)
        self.enable()
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=POLICY, at=1000)
        self.assertEqual(self.state(ref)['stage'], 'pending')
        # A newer attempt opening makes the queued request stale.
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        lifecycle._append_event(task_dir, 'attempt-opened', {
            'attemptId': 'attempt-2', 'at': 3000})
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.claim_delivery(self.root, ref['taskKey'],
                                          holder='tick:rt', at=3000)
        self.assertEqual(ctx.exception.code, 'delivery_attempt_stale')
        result = delivery_queue.sync_task(self.root, ref['taskKey'],
                                          policy=POLICY, at=3000)
        self.assertTrue(result['resolved'])
        state = self.state(ref)
        self.assertEqual(state['stage'], 'superseded')
        self.assertEqual(state['resolved']['reason'], 'attempt_superseded')


class ClaimTests(QueueCase):
    def pending(self, issue=123, at=2000):
        ref = self.accepted(issue=issue, at=at)
        self.enable()
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=POLICY, at=1000)
        return ref

    def test_manual_claim_blocks_sweep_claim(self):
        ref = self.pending()
        manual = delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder='operator:manual', at=3000)
        self.assertTrue(manual['claimed'])
        self.assertEqual(manual['generation'], 1)
        # The same holder re-enters idempotently; another holder is refused.
        again = delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder='operator:manual', at=3001)
        self.assertTrue(again['already'])
        self.assertEqual(again['opKey'], manual['opKey'])
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.claim_delivery(self.root, ref['taskKey'],
                                          holder='tick:rt', at=3002)
        self.assertEqual(ctx.exception.code, 'delivery_lease_held')
        swept = delivery_queue.sync_pending(
            self.root, policy=POLICY, at=3003, holder='tick:rt')
        self.assertEqual(swept['claimed'], [])
        self.assertEqual(self.ops(ref).count('claim'), 1)
        # Manual completion frees the task; the sweep stays out.
        done = delivery_queue.complete_delivery(
            self.root, ref['taskKey'], generation=manual['generation'],
            op_key=manual['opKey'],
            outcome={'state': 'delivered', 'reason': 'manual'}, at=4000)
        self.assertTrue(done['completed'])
        self.assertEqual(self.state(ref)['stage'], 'delivered')
        swept = delivery_queue.sync_pending(
            self.root, policy=POLICY, at=5000, holder='tick:rt')
        self.assertEqual(swept['claimed'], [])

    def test_claim_for_launch_takes_the_same_mutex(self):
        # Issue #699 AD4: the manual entry materializes (idempotently) and
        # claims through the same mutex the sweep uses.
        ref = self.pending()
        claim = delivery_queue.claim_for_launch(
            self.root, ref['taskKey'], holder='manual:op', at=3000,
            policy=POLICY)
        self.assertTrue(claim['claimed'])
        self.assertEqual(self.state(ref)['stage'], 'claimed')
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.claim_delivery(self.root, ref['taskKey'],
                                          holder='tick:rt', at=3001)
        self.assertEqual(ctx.exception.code, 'delivery_lease_held')

    def test_claim_for_launch_disabled_or_backlog_is_not_a_claim(self):
        ref = self.accepted(at=2000)
        # No policy at all: nothing to claim, manual delivery stays unqueued.
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.claim_for_launch(
                self.root, ref['taskKey'], holder='manual:op', at=3000)
        self.assertEqual(ctx.exception.code, 'delivery_request_absent')
        # Enabled but the acceptance predates the watermark: backlog waits
        # for an explicit promote, it is never claimable.
        self.enable()
        delivery_queue.sync_task(self.root, ref['taskKey'],
                                 policy=POLICY, at=3000)
        self.assertEqual(self.state(ref)['stage'], 'backlog')
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.claim_for_launch(
                self.root, ref['taskKey'], holder='manual:op', at=4000,
                policy=POLICY)
        self.assertEqual(ctx.exception.code, 'delivery_not_claimable')

    def test_claim_for_launch_refuses_unresolved_intent(self):
        # Issue #699 AD4: the manual entry never takes over a request that
        # still carries an unresolved launch intent — expired running,
        # blocked-uncertain, manual or tick. Only the reconcile path may
        # resolve it; a fresh claim would mint a second session.
        ref = self.pending()
        first = delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder='tick:rt', lease_ms=1000,
            at=3000)
        self.assertTrue(first['claimed'])
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=first['generation'],
            op_key=first['opKey'], stage='launching',
            detail={'launch': {'phase': 'intent', 'opKey': first['opKey'],
                               'generation': first['generation']}},
            at=3100)
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.claim_for_launch(
                self.root, ref['taskKey'], holder='manual:op', at=5000,
                policy=POLICY)
        self.assertEqual(ctx.exception.code, 'delivery_launch_unresolved')
        # The tick's own claim path keeps takeover rights for reconcile.
        takeover = delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder='tick:rt2', lease_ms=1000,
            at=5000)
        self.assertTrue(takeover['claimed'])
        self.assertTrue(takeover['takeover'])

    def test_claim_for_launch_expect_mismatch_refuses_before_claim(self):
        ref = self.pending()
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.claim_for_launch(
                self.root, ref['taskKey'], holder='manual:op', at=3000,
                policy=POLICY, expect={'attemptId': 'attempt-999'})
        self.assertEqual(ctx.exception.code, 'delivery_request_mismatch')
        self.assertEqual(self.ops(ref), ['request'])
        claim = delivery_queue.claim_for_launch(
            self.root, ref['taskKey'], holder='manual:op', at=3001,
            policy=POLICY, expect={'attemptId': 'attempt-1',
                                   'reviewedHead': 'c' * 40})
        self.assertTrue(claim['claimed'])

    def test_claim_for_launch_enabled_without_request_fails_closed(self):
        # Enabled policy but sync produced no request (repo mismatch):
        # fail closed, never proceed as if unqueued.
        ref = self.accepted(at=2000)
        wrong = dict(POLICY, target={'repo': 'other-repo', 'remote': 'origin',
                                     'branch': 'main'})
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.claim_for_launch(
                self.root, ref['taskKey'], holder='manual:op', at=3000,
                policy=wrong)
        self.assertEqual(ctx.exception.code, 'delivery_request_missing')
        self.assertEqual(self.ops(ref), [])

    def test_expired_lease_takeover_invalidates_old_generation(self):
        ref = self.pending()
        first = delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder='tick:rt', lease_ms=1000, at=3000)
        self.assertTrue(first['claimed'])
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=first['generation'],
            op_key=first['opKey'], stage='launching', at=3100)
        # Crash: the lease lapses and the next sweep reclaims the SAME request.
        second = delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder='tick:rt2', lease_ms=1000,
            at=5000)
        self.assertTrue(second['claimed'])
        self.assertTrue(second['takeover'])
        self.assertEqual(second['generation'], 2)
        self.assertNotEqual(second['opKey'], first['opKey'])
        self.assertEqual(second['request']['requestKey'],
                         first['request']['requestKey'])
        # The stale generation can no longer write back.
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.advance_delivery(
                self.root, ref['taskKey'], generation=first['generation'],
                op_key=first['opKey'], stage='running', at=5100)
        self.assertEqual(ctx.exception.code, 'delivery_generation_stale')
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.complete_delivery(
                self.root, ref['taskKey'], generation=first['generation'],
                op_key=first['opKey'], outcome={'state': 'delivered'}, at=5100)
        self.assertEqual(ctx.exception.code, 'delivery_generation_stale')
        ok = delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=second['generation'],
            op_key=second['opKey'], stage='launching', at=5100)
        self.assertTrue(ok['advanced'])

    def test_stage_edges_and_backoff(self):
        ref = self.pending()
        claim = delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder='tick:rt', lease_ms=1000, at=3000)
        # Issue #699: claimed -> running is the manual entry's collapsed
        # create+send; skipping straight to verifying is still refused.
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.advance_delivery(
                self.root, ref['taskKey'], generation=claim['generation'],
                op_key=claim['opKey'], stage='verifying', at=3050)
        self.assertEqual(ctx.exception.code, 'delivery_transition_not_allowed')
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=claim['generation'],
            op_key=claim['opKey'], stage='running', at=3060)
        blocked = delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=claim['generation'],
            op_key=claim['opKey'], stage='blocked', error='launch_failed',
            next_check_at=9000, at=3200)
        self.assertTrue(blocked['advanced'])
        state = self.state(ref)
        self.assertEqual(state['lastError']['code'], 'launch_failed')
        # Lease lapsed but backoff has not: a different holder is refused.
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.claim_delivery(self.root, ref['taskKey'],
                                          holder='tick:other', at=8000)
        self.assertEqual(ctx.exception.code, 'delivery_not_claimable')
        reclaimed = delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder='tick:other', at=9000)
        self.assertEqual(reclaimed['generation'], 2)

    def test_post_merge_closeout_has_own_claim_budget(self):
        # Issue #867: a request that spent every pre-merge claim before the
        # merge fact landed must still claim its post-merge closeout — on its
        # own bounded budget, not the exhausted delivery retries.
        ref = self.pending()
        # maxRetries=2 allows claims while claims < 3: three claim/blocked
        # rounds exhaust the pre-merge budget.
        at = 3000
        for _ in range(3):
            claim = delivery_queue.claim_delivery(
                self.root, ref['taskKey'], holder='tick:rt', lease_ms=1000,
                at=at)
            delivery_queue.advance_delivery(
                self.root, ref['taskKey'], generation=claim['generation'],
                op_key=claim['opKey'], stage='blocked', error='launch_failed',
                next_check_at=at + 100, at=at + 50)
            at += 200
        state = self.state(ref)
        self.assertEqual((state['stage'], state['claims'],
                          state['postMergeClaims']), ('blocked', 3, 0))
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.claim_delivery(self.root, ref['taskKey'],
                                          holder='tick:rt', at=at)
        self.assertEqual(ctx.exception.code, 'delivery_retries_exhausted')
        # The merge fact lands and sync resolves the blocked request.
        at += 100
        head = state['request']['reviewedHead']
        lifecycle.record_task_record(self.root, ref['taskKey'], {
            'recordType': 'delivery', 'merged': True, 'headSha': head,
            'commit': 'a' * 40, 'sourceAttemptId': 'attempt-1'})
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=POLICY,
                                 at=at)
        state = self.state(ref)
        self.assertEqual((state['stage'], state['postMergeClaims']),
                         ('merged', 0))
        # Closeout claims now spend postMergeClaims: merged -> claimed ->
        # closing -> blocked(after merge) -> reclaim, bounded at retries + 1.
        for expected in (1, 2, 3):
            claim = delivery_queue.claim_delivery(
                self.root, ref['taskKey'], holder='tick:rt', lease_ms=1000,
                at=at)
            self.assertTrue(claim['claimed'])
            self.assertTrue(claim['postMerge'])
            delivery_queue.advance_delivery(
                self.root, ref['taskKey'], generation=claim['generation'],
                op_key=claim['opKey'], stage='closing', at=at + 10)
            delivery_queue.advance_delivery(
                self.root, ref['taskKey'], generation=claim['generation'],
                op_key=claim['opKey'], stage='blocked',
                error='closeout_failed', next_check_at=at + 20, at=at + 15)
            at += 100
            state = self.state(ref)
            self.assertEqual(state['stage'], 'blocked')
            self.assertEqual(state['resolved']['state'], 'merged')
            self.assertEqual(state['postMergeClaims'], expected)
        # The post-merge budget is spent too: further claims refuse, but the
        # pre-merge claims count is untouched by the closeout attempts beyond
        # the shared total.
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.claim_delivery(self.root, ref['taskKey'],
                                          holder='tick:rt', at=at)
        self.assertEqual(ctx.exception.code, 'delivery_retries_exhausted')
        state = self.state(ref)
        self.assertEqual((state['claims'], state['postMergeClaims']), (6, 3))
        # The wire view reads the same post-merge budget: no retry offered
        # once it is spent, and both counters are exposed.
        view = delivery_queue.delivery_view(state, at=at,
                                            max_retries=POLICY['maxRetries'])
        self.assertEqual(view['operations'], [])
        self.assertEqual((view['claims'], view['postMergeClaims']), (6, 3))

    def test_sweep_reclaims_expired_lease_takeover(self):
        ref = self.pending()
        first = delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder='tick:rt', lease_ms=1000, at=3000)
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=first['generation'],
            op_key=first['opKey'], stage='launching', at=3100)
        # The lease lapses at 4000: the next sweep itself performs the
        # takeover under a new generation — crash recovery without a manual claim.
        swept = delivery_queue.sync_pending(
            self.root, policy=POLICY, at=5000, holder='tick:rt2')
        self.assertEqual([row['taskKey'] for row in swept['claimed']],
                         [ref['taskKey']])
        self.assertEqual(swept['claimed'][0]['generation'], 2)
        state = self.state(ref)
        self.assertEqual((state['stage'], state['lease']['holder']),
                         ('claimed', 'tick:rt2'))
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.complete_delivery(
                self.root, ref['taskKey'], generation=first['generation'],
                op_key=first['opKey'], outcome={'state': 'delivered'}, at=5100)
        self.assertEqual(ctx.exception.code, 'delivery_generation_stale')

    def test_sweep_retries_blocked_after_backoff(self):
        ref = self.pending()
        claim = delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder='tick:rt', lease_ms=1000, at=3000)
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=claim['generation'],
            op_key=claim['opKey'], stage='blocked', error='launch_failed',
            next_check_at=9000, at=3200)
        early = delivery_queue.sync_pending(
            self.root, policy=POLICY, at=8000, holder='tick:rt')
        self.assertEqual(early['claimed'], [])
        swept = delivery_queue.sync_pending(
            self.root, policy=POLICY, at=9000, holder='tick:rt')
        self.assertEqual([row['taskKey'] for row in swept['claimed']],
                         [ref['taskKey']])
        self.assertEqual(swept['claimed'][0]['generation'], 2)

    def test_terminal_sweep_rechecks_new_acceptance(self):
        key = self.pending()['taskKey']
        path = self.root / 'ledger' / 'tasks' / key
        claim = delivery_queue.claim_delivery(self.root, key, holder='tick', at=3000)
        delivery_queue.complete_delivery(
            self.root, key, generation=claim['generation'], op_key=claim['opKey'],
            outcome={'state': 'delivered'}, at=4000)
        with mock.patch.object(delivery_queue, 'sync_task') as sync:
            delivery_queue.sync_pending(self.root, policy=POLICY, at=5000)
            sync.assert_not_called()
        lifecycle._append_event(path, 'transition', {
            'attemptId': 'attempt-2', 'to': 'Accepted', 'at': 6000,
            'evidence': {'reviewedHeadSha': 'b' * 40}})
        swept = delivery_queue.sync_pending(self.root, policy=POLICY, at=7000)
        self.assertEqual(swept['queued'], [key])

    def test_concurrent_claims_respect_max_concurrent(self):
        first = self.pending(issue=124, at=2000)
        second = self.pending(issue=125, at=2001)
        delivered_history(self.root)
        policy = dict(POLICY, maxConcurrent=1)
        swept = delivery_queue.sync_pending(
            self.root, policy=policy, at=1000, holder='tick:rt')
        self.assertEqual(len(swept['claimed']), 1)
        claimed_key = swept['claimed'][0]['taskKey']
        ref = first if claimed_key == first['taskKey'] else second
        other = second if ref is first else first
        self.assertEqual(self.state(other)['stage'], 'pending')
        self.assertEqual(delivery_queue.sync_pending(
            self.root, policy=policy, at=1500, limit=1)['claimed'], [])
        # Completing the first frees the slot for the next sweep.
        state = self.state(ref)
        delivery_queue.complete_delivery(
            self.root, ref['taskKey'], generation=state['generation'],
            op_key=state['lease']['opKey'],
            outcome={'state': 'delivered'}, at=2000)
        swept = delivery_queue.sync_pending(
            self.root, policy=policy, at=3000, holder='tick:rt')
        self.assertEqual([row['taskKey'] for row in swept['claimed']],
                         [other['taskKey']])


class RetryAndViewTests(QueueCase):
    """Issue #701 AD6: operator retry reuses the request; the wire view."""

    def pending(self, issue=123, at=2000):
        ref = self.accepted(issue=issue, at=at)
        self.enable()
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=POLICY, at=1000)
        return ref

    def blocked(self, ref, error='launch_failed', at=3000):
        claim = delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder='tick:rt', lease_ms=1000, at=at)
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=claim['generation'],
            op_key=claim['opKey'], stage='blocked', error=error,
            next_check_at=at + 6000, at=at + 100)
        return claim

    def test_retry_requeues_same_request_and_frees_backoff(self):
        ref = self.pending()
        self.blocked(ref)
        request_key = self.state(ref)['requestKey']
        state = self.state(ref)
        self.assertEqual((state['stage'], state['lastStage']),
                         ('blocked', 'claimed'))
        retried = delivery_queue.retry_delivery(
            self.root, ref['taskKey'], at=4000, max_retries=POLICY['maxRetries'],
            expect={'requestKey': request_key})
        self.assertTrue(retried['retried'])
        state = self.state(ref)
        self.assertEqual(state['stage'], 'pending')
        self.assertIsNone(state['nextCheckAt'])
        # Same request, same budget: claims and requestKey are untouched.
        self.assertEqual(state['requestKey'], request_key)
        self.assertEqual(state['claims'], 1)
        self.assertIn('retry', self.ops(ref))
        # Backoff no longer gates: the next sweep claims immediately.
        swept = delivery_queue.sync_pending(
            self.root, policy=POLICY, at=4100, holder='tick:rt')
        self.assertEqual([row['taskKey'] for row in swept['claimed']],
                         [ref['taskKey']])
        self.assertEqual(swept['claimed'][0]['generation'], 2)

    def test_retry_refusals(self):
        # No request at all: accepted while the policy was still disabled.
        bare = self.accepted(issue=124, at=2000)
        ref = self.pending()
        # Not blocked yet.
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.retry_delivery(self.root, ref['taskKey'], at=3000)
        self.assertEqual(ctx.exception.code, 'delivery_not_blocked')
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.retry_delivery(self.root, bare['taskKey'], at=3000)
        self.assertEqual(ctx.exception.code, 'delivery_request_absent')
        self.blocked(ref)
        # Stale requestKey from an older snapshot refuses.
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.retry_delivery(
                self.root, ref['taskKey'], at=4000,
                expect={'requestKey': 'dq-bogus'})
        self.assertEqual(ctx.exception.code, 'delivery_request_mismatch')
        # Budget exhausted: maxRetries=0 leaves no claim headroom.
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.retry_delivery(
                self.root, ref['taskKey'], at=4000, max_retries=0)
        self.assertEqual(ctx.exception.code, 'delivery_retries_exhausted')
        self.assertEqual(self.state(ref)['stage'], 'blocked')

    def test_promote_expect_mismatch_refuses(self):
        ref = self.accepted(at=2000)
        self.enable()
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=POLICY, at=3000)
        self.assertEqual(self.state(ref)['stage'], 'backlog')
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.promote_delivery(
                self.root, ref['taskKey'], at=4000,
                expect={'requestKey': 'dq-bogus'})
        self.assertEqual(ctx.exception.code, 'delivery_request_mismatch')
        self.assertEqual(self.state(ref)['stage'], 'backlog')

    def test_retry_with_unresolved_launch_still_blocks_manual_claim(self):
        # A blocked request carrying a launch intent may be retried — the tick
        # reconciles it — but the manual entry must never claim around the
        # unresolved intent, even after the retry moved it to pending.
        ref = self.pending()
        claim = delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder='tick:rt', lease_ms=1000, at=3000)
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=claim['generation'],
            op_key=claim['opKey'], stage='launching',
            detail={'launch': {'phase': 'sent',
                               'opKey': claim['opKey'],
                               'generation': claim['generation']}},
            at=3100)
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=claim['generation'],
            op_key=claim['opKey'], stage='blocked', error='delivery_session_gone',
            detail={'launch': {'phase': 'sent', 'opKey': claim['opKey'],
                               'generation': claim['generation'],
                               'error': 'delivery_session_gone',
                               'blockedAt': 3200}},
            next_check_at=9000, at=3200)
        delivery_queue.retry_delivery(self.root, ref['taskKey'], at=4000,
                                      max_retries=POLICY['maxRetries'])
        self.assertEqual(self.state(ref)['stage'], 'pending')
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.claim_for_launch(
                self.root, ref['taskKey'], holder='manual:op', at=4100,
                policy=POLICY)
        self.assertEqual(ctx.exception.code, 'delivery_launch_unresolved')
        # The reconcile-owning path still claims it.
        takeover = delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder='tick:rt2', at=4100)
        self.assertTrue(takeover['claimed'])

    def test_delivery_view_buckets_operations_and_attention(self):
        ref = self.accepted(at=2000)
        self.enable()
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=POLICY, at=1000)
        state = self.state(ref)
        view = delivery_queue.delivery_view(state, at=1500,
                                            max_retries=POLICY['maxRetries'])
        self.assertEqual((view['stage'], view['bucket']), ('pending', 'queued'))
        self.assertEqual(view['operations'], [])
        self.assertFalse(view['humanNeeded'])
        self.assertNotIn('worktree', view)
        request_key = view['requestKey']
        # Backlog offers promote; blocked-with-budget offers retry.
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=POLICY,
                                 at=1600)
        self.blocked(ref, error='delivery_agent_unconfigured')
        view = delivery_queue.delivery_view(self.state(ref), at=5000,
                                            max_retries=POLICY['maxRetries'])
        self.assertEqual((view['stage'], view['bucket']), ('blocked', 'blocked'))
        self.assertEqual(view['operations'], ['retry'])
        self.assertTrue(view['humanNeeded'])
        self.assertEqual(view['attention'], 'delivery_agent_unconfigured')
        self.assertEqual(view['lastError']['code'],
                         'delivery_agent_unconfigured')
        self.assertEqual(view['lastStage'], 'claimed')
        self.assertEqual(view['requestKey'], request_key)
        # A transient backoff blocks without demanding a human.
        delivery_queue.retry_delivery(self.root, ref['taskKey'], at=6000,
                                      max_retries=POLICY['maxRetries'])
        claim = delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder='tick:rt', lease_ms=1000, at=6100)
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=claim['generation'],
            op_key=claim['opKey'], stage='blocked', error='delivery_session_gone',
            next_check_at=20000, at=6200)
        view = delivery_queue.delivery_view(self.state(ref), at=7000,
                                            max_retries=POLICY['maxRetries'])
        self.assertFalse(view['humanNeeded'])
        self.assertIsNone(view['attention'])

    def test_delivery_view_terminal_resolved_pr(self):
        ref = self.accepted(at=2000)
        self.enable()
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=POLICY, at=1000)
        head = self.state(ref)['request']['reviewedHead']
        lifecycle.record_task_record(self.root, ref['taskKey'], {
            'recordType': 'delivery', 'merged': True, 'headSha': head,
            'commit': 'e' * 40, 'prUrl': 'https://example.test/pr/7',
            'sourceAttemptId': 'attempt-1'})
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=POLICY, at=2000)
        view = delivery_queue.delivery_view(self.state(ref), at=2500)
        self.assertEqual((view['stage'], view['bucket']), ('merged', 'delivered'))
        self.assertEqual(view['resolved']['prUrl'], 'https://example.test/pr/7')
        self.assertEqual(view['operations'], [])

    def test_sync_pending_allow_launch_and_skip_launch_tasks(self):
        # Issue #761: suppressing new launches (queue-wide or per-task path
        # stop) still resolves merged tasks and claims postMerge closeout.
        self.enable()
        delivery_queue.ensure_watermark(self.root, POLICY, 1000)
        merged_ref = self.accepted(issue=753, attempt='attempt-m', at=2000)
        pending_ref = self.accepted(issue=754, attempt='attempt-p', at=2100)
        other_ref = self.accepted(issue=755, attempt='attempt-o', at=2200)
        delivery_queue.sync_pending(self.root, policy=POLICY, at=2300,
                                    claim=False)
        # Put merged_ref into expired `launching` (phase: sent), then record
        # the proven merge fact on taskFlow.
        claim = delivery_queue.claim_delivery(
            self.root, merged_ref['taskKey'], holder='tick:old',
            lease_ms=500, at=2400)
        delivery_queue.advance_delivery(
            self.root, merged_ref['taskKey'], generation=claim['generation'],
            op_key=claim['opKey'], stage='launching',
            detail={'launch': {'phase': 'sent', 'opKey': claim['opKey'],
                               'generation': claim['generation']}},
            at=2500)
        head = self.state(merged_ref)['request']['reviewedHead']
        lifecycle.record_task_record(self.root, merged_ref['taskKey'], {
            'recordType': 'delivery', 'merged': True, 'headSha': head,
            'commit': 'f' * 40, 'sourceAttemptId': 'attempt-m'})

        # allow_launch=False: resolves and claims merged_ref for postMerge,
        # but never claims pending_ref or other_ref.
        out = delivery_queue.sync_pending(
            self.root, policy=dict(POLICY, maxConcurrent=3), at=4000,
            holder='tick:rt', allow_launch=False)
        self.assertIn(merged_ref['taskKey'], out['resolved'])
        self.assertEqual([row['taskKey'] for row in out['claimed']],
                         [merged_ref['taskKey']])
        self.assertTrue(out['claimed'][0]['postMerge'])
        self.assertEqual(self.state(pending_ref)['stage'], 'pending')
        self.assertEqual(self.state(other_ref)['stage'], 'pending')

        # skip_launch_tasks skips only the targeted task, allowing other_ref.
        out2 = delivery_queue.sync_pending(
            self.root, policy=dict(POLICY, maxConcurrent=3), at=4100,
            holder='tick:rt2', skip_launch_tasks={pending_ref['taskKey']})
        self.assertEqual([row['taskKey'] for row in out2['claimed']],
                         [other_ref['taskKey']])
        self.assertEqual(self.state(pending_ref)['stage'], 'pending')


class ProjectionTests(QueueCase):
    def test_status_and_delivery_state_are_read_only(self):
        ref = self.accepted(at=2000)
        self.enable()
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=POLICY, at=1000)
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        before = sorted(p.name for p in (task_dir / 'events').iterdir())
        report = lifecycle.status(self.root, ref['taskKey'])
        self.assertEqual(report['deliveryQueue']['stage'], 'pending')
        self.assertEqual(delivery_queue.delivery_state(
            self.root, ref['taskKey'])['requestKey'],
            report['deliveryQueue']['requestKey'])
        after = sorted(p.name for p in (task_dir / 'events').iterdir())
        self.assertEqual(before, after)


if __name__ == '__main__':
    unittest.main()
