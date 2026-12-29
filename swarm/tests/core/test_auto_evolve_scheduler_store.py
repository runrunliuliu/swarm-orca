"""SchedulerStore dependency-states cache and backfill tests."""
import json
import auto_evolve_lifecycle as lifecycle
import auto_evolve_scheduler as scheduler
from auto_evolve_fixture import LifecycleCase, delivered_attempt, window
from auto_evolve_plan_fixture import NOW, issue, snapshot
from auto_evolve_scheduler_fixture import (
    SchedulerCase,
    queue,
)

class StoreTests(SchedulerCase):
    """SchedulerStore dependency-states cache and backfill tests"""

    def test_dependency_state_cache_persists_across_restart_and_enforces_bounds(self):
        root = self.root / 'dep-cache'
        store = scheduler.open_store(root, clock=lambda: self.at)
        store.authorize(**self.grant)
        repo = self.grant['repo']

        # Persist via scheduler reconciliation facts and snapshot observations.
        store.record_dependency_states(repo, [
            {'issue': 439, 'state': 'closed', 'source': 'scheduler_reconcile',
             'observedAt': self.at, 'detail': 'attempt-439'},
            {'issue': 438, 'state': 'merged', 'source': 'snapshot_timeline_pr',
             'observedAt': self.at, 'detail': 'pr#463'},
            # Untrusted source and unknown state must never be trusted.
            {'issue': 500, 'state': 'closed', 'source': 'issue_body',
             'observedAt': self.at},
            {'issue': 501, 'state': 'unknown', 'source': 'scheduler_reconcile',
             'observedAt': self.at},
        ])
        # Simulate restart with a fresh SchedulerStore instance.
        restarted = scheduler.open_store(root, clock=lambda: self.at)
        self.assertEqual(restarted.dependency_states(repo, now=self.at),
                         {'439': 'closed', '438': 'merged'})
        self.assertEqual(restarted.dependency_states('id:other-repo', now=self.at), {})

        # Fail-closed on expiry and future timestamps.
        expired_now = self.at + scheduler.DEPENDENCY_CACHE_TTL_MS + 1
        self.assertEqual(restarted.dependency_states(repo, now=expired_now), {})
        past_now = self.at - scheduler.CLOCK_SKEW_MS - 1
        self.assertEqual(restarted.dependency_states(repo, now=past_now), {})

        # Snapshot extraction skips open issues even if a merged PR mentions them.
        obs = scheduler.extract_snapshot_dependency_observations({
            'at': self.at,
            'issues': [issue(10, state='open'), issue(11, state='closed')],
            'pullRequests': [
                {'number': 70, 'state': 'merged', 'linkedIssues': [10, 12]},
                {'number': 71, 'state': 'open', 'linkedIssues': [13]},
            ],
        })
        by_issue = {row['issue']: row for row in obs}
        self.assertEqual(by_issue[10]['state'], 'open')
        self.assertEqual(by_issue[11]['state'], 'closed')
        self.assertEqual(by_issue[12]['state'], 'merged')
        self.assertNotIn(13, by_issue)

    def test_dependency_state_cache_unblocks_downstream_issue_in_tick(self):
        root = self.root / 'dep-unblock'
        store = scheduler.open_store(root, clock=lambda: self.at)
        store.authorize(**self.grant)
        downstream = issue(440, body='Depends on: #439\n\nAcceptance:\n- done')

        def make_snap():
            data = queue(440, at=self.at)
            data['issues'] = [downstream]
            return data

        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': request['poolId']},
                    'delivery': {'verdict': 'development_started'}}

        # Without cache or authorization entry, #440 stays waiting/dependency_unverified.
        first = store.tick(make_snap, runtime_id='runtime-test', launch=launch)
        self.assertEqual(first['action'], 'no_launch')
        self.assertEqual(first['plan']['status'], 'waiting')
        self.assertEqual(calls, [])

        # Reconciliation observes #439 closed; persist and reopen store (restart).
        store.tick(make_snap, runtime_id='runtime-test', launch=launch,
                   facts={'issueStates': {'439': 'closed'}})
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]['issue'], 440)

        # Verify the persisted cache survives restart on disk.
        restarted = scheduler.open_store(root, clock=lambda: self.at)
        self.assertEqual(restarted.dependency_states(self.grant['repo'], now=self.at),
                         {'439': 'closed', '440': 'open'})

    def test_plan_dependency_states_drops_stale_open_keeps_resolved(self):
        # #534: a cached `open` for an issue absent from the open listing is
        # unverifiable TTL residue — only resolved states may be injected.
        states = scheduler.plan_dependency_states(
            {'439': 'open', '438': 'closed', '437': 'merged', '436': 'closed'},
            [issue(436), issue(435, state='closed')])
        self.assertEqual(states, {'438': 'closed', '437': 'merged'})
        self.assertEqual(scheduler.plan_dependency_states(None, [issue(1)]), {})
        self.assertEqual(scheduler.plan_dependency_states({}, [issue(1)]), {})

    def test_stale_cached_open_dependency_retries_refresh_then_unblocks(self):
        # #534 end to end at the scheduler layer: round 1 cached `open` for a
        # prerequisite that has since left the open listing; the stale entry
        # must not pin the downstream issue on `dependency_open`. Once the
        # collect round's `github.workItem` refresh records `closed`, the
        # next tick launches.
        root = self.root / 'dep-stale-open'
        store = scheduler.open_store(root, clock=lambda: self.at)
        store.authorize(**self.grant)
        repo = self.grant['repo']
        store.record_dependency_states(repo, [
            {'issue': 439, 'state': 'open', 'source': 'snapshot_issue',
             'observedAt': self.at}], at=self.at)
        data = queue(440, at=self.at)
        data['issues'] = [issue(440, body='Depends on: #439\n\nAcceptance:\n- done')]

        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': request['poolId']},
                    'delivery': {'verdict': 'development_started'}}

        first = store.tick(lambda: data, runtime_id='runtime-test', launch=launch)
        self.assertEqual(first['action'], 'no_launch')
        self.assertEqual(first['plan']['status'], 'waiting')
        self.assertEqual(calls, [])

        # The collect round's bounded probe observed the real `closed` state.
        store.record_dependency_states(repo, [
            {'issue': 439, 'state': 'closed', 'source': 'dependency_refresh',
             'observedAt': self.at}], at=self.at)
        second = store.tick(lambda: data, runtime_id='runtime-test', launch=launch)
        self.assertEqual(second['action'], 'launched')
        self.assertEqual(calls[0]['issue'], 440)


class DependencyBackfillTests(LifecycleCase):
    """#473: cold-start seeding of dependency-states.json from local ledger
    terminal evidence — Accepted attempts with a proven merge record."""

    def setUp(self):
        super().setUp()
        self.at = NOW
        self.repo = 'id:repo-test'

    def store(self):
        return scheduler.open_store(self.root, clock=lambda: self.at)

    def test_cold_start_seeds_only_proven_merges_once(self):
        delivered_attempt(self.root, issue=439, attempt='a-439', at=self.at)
        # Accepted but explicitly unmerged, Accepted with no merge record,
        # and a merged delivery for another repo are all not evidence.
        delivered_attempt(self.root, issue=438, attempt='a-438',
                          merged=False, at=self.at)
        delivered_attempt(self.root, issue=437, attempt='a-437',
                          merged=None, at=self.at)
        delivered_attempt(self.root, issue=436, attempt='a-436',
                          repo='id:other-repo', at=self.at)
        cache = self.root / 'dependency-states.json'
        self.assertFalse(cache.exists())

        states = self.store().dependency_states(self.repo, now=self.at)
        self.assertEqual(states, {'439': 'merged'})
        document = json.loads(cache.read_text())
        entry = document['repos'][self.repo]['439']
        self.assertEqual((entry['state'], entry['source'], entry['observedAt']),
                         ('merged', 'ledger_merge', self.at))
        self.assertEqual(document['backfill'][self.repo], self.at)

        # Idempotent: the second read neither rewrites the file nor rescans —
        # evidence recorded after the marker is not picked up.
        before = cache.read_bytes()
        self.assertEqual(self.store().dependency_states(self.repo, now=self.at), states)
        self.assertEqual(cache.read_bytes(), before)
        delivered_attempt(self.root, issue=435, attempt='a-435', at=self.at)
        self.assertEqual(self.store().dependency_states(self.repo, now=self.at), states)

    def test_backfill_never_rolls_back_a_fresher_cache_entry(self):
        # The ledger merge predates the cached live observation, so the
        # fresher 'open' survives the cold-start merge.
        delivered_attempt(self.root, issue=439, attempt='a-439',
                          at=self.at - 1000)
        store = self.store()
        store.record_dependency_states(self.repo, [
            {'issue': 439, 'state': 'open', 'source': 'snapshot_issue',
             'observedAt': self.at}], at=self.at)
        self.assertEqual(store.dependency_states(self.repo, now=self.at),
                         {'439': 'open'})
        # A newer ledger merge does supersede an older cached entry.
        store2_root = self.root / 'newer'
        delivered_attempt(store2_root, issue=440, attempt='a-440', at=self.at)
        store2 = scheduler.open_store(store2_root, clock=lambda: self.at)
        store2.record_dependency_states(self.repo, [
            {'issue': 440, 'state': 'closed', 'source': 'snapshot_issue',
             'observedAt': self.at - 2000}], at=self.at)
        self.assertEqual(store2.dependency_states(self.repo, now=self.at),
                         {'440': 'merged'})

    def test_ledger_backfill_unblocks_downstream_issue_in_tick(self):
        root = self.root / 'dep-seed'
        delivered_attempt(root, issue=439, attempt='a-439', at=self.at)
        store = scheduler.open_store(root, clock=lambda: self.at)
        data = queue(440, at=self.at)
        data['issues'] = [issue(440, body='Depends on: #439\n\nAcceptance:\n- done')]
        store.authorize(repo='id:repo-test',
                        provider_identity=data['authorization']['providerIdentity'],
                        runtime_id='runtime-test',
                        deadline_at=NOW + 12 * 3_600_000)

        calls = []

        def launch(request):
            calls.append(request)
            return {'status': 'started',
                    'identity': {'status': 'verified', 'poolId': request['poolId']},
                    'delivery': {'verdict': 'development_started'}}

        result = store.tick(lambda: data, runtime_id='runtime-test', launch=launch)
        self.assertEqual(result['action'], 'launched')
        self.assertEqual(calls[0]['issue'], 440)

    def test_semantically_corrupt_ledger_task_is_skipped_not_fatal(self):
        # A decodable task whose folded events violate the expected shape
        # (a list quota window) must not abort the whole cold-start scan.
        delivered_attempt(self.root, issue=439, attempt='a-439', at=self.at)
        ref = self.reserve('a-corrupt')
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        lifecycle._append_event(task_dir, 'snapshot', {
            'attemptId': ref['attemptId'], 'phase': 'closing',
            'snapshot': ['not', 'a', 'window']})

        states = self.store().dependency_states(self.repo, now=self.at)
        self.assertEqual(states, {'439': 'merged'})

