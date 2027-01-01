"""Tick orchestration: launch admission, task tier, briefs, agent policy, sweeps."""
import copy
import fcntl
import hashlib
import io
import json
import os
import stat
import subprocess
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import auto_evolve_center as center
import auto_evolve_cli as cli
import auto_evolve_delivery_queue as delivery_queue
import auto_evolve_evidence as evidence
import auto_evolve_taskflow as taskflow
import auto_evolve_tick as tick
from auto_evolve_fixture import (LifecycleCase, change, delivered_attempt,
                                 params, window)
from auto_evolve_plan_fixture import NOW, issue, quota
from core.test_auto_evolve_plan import FakeTransport
from auto_evolve_scheduler_fixture import queue
from core.test_auto_evolve_taskflow import commit_file, git
from auto_evolve_tick_fixture import MentoredTickCase, TickCase


class ParallelMentorTests(MentoredTickCase):

    def test_second_pair_uses_independent_mentor_admission(self):
        self.enable_mentored()
        self.auth.pop('concurrency')
        self.authorize(scope={'poolConcurrency': {'pool': 2, 'pool2': 2}},
                       launch_mode='mentored')
        self.parallel_terminals = {}
        self.pool_constraint_capability = True
        self.unblock_issue2()
        first = self.run_tick('--execute')['result']
        receipt, tree = self.mentor_receipt(first['attemptId'])
        self.assertEqual(receipt['status'], 'active')
        receipt['workerTask'] = {**(receipt.get('workerTask') or {}), 'planGate': 'seen'}
        self.store.record_launch(first['attemptId'], {'status': 'unconfirmed', 'worktree': tree})
        binding = {'poolId': 'pool', 'launches': [
            {'clientMutationId': first['attemptId'], 'terminalHandle': 'term-1'}]}
        reads = []

        def route(params):
            reads.append(params)
            decision = copy.deepcopy(self.fake.quota)
            pools = decision['poolSnapshots']
            pools['pool'].update(activeInFlight=1, maxConcurrency=2)
            pools['pool2'].update(activeInFlight=1, maxConcurrency=4)
            if params.get('autoEvolvePoolConstraint') == binding:
                pools['pool']['autoEvolveInFlight'] = binding['launches']
                decision['rankedCandidates'][1].update(
                    eligible=False, skipReasons=['auto_evolve_pool_excluded'])
            if 'autoEvolveCandidate' in params:
                decision['autoEvolveCandidate'] = params['autoEvolveCandidate']
                decision['selectedCandidateId'] = params['autoEvolveCandidate']['candidateId']
            return decision

        # Both the host and the grant can cap an otherwise healthy pool.
        pool = route({})['poolSnapshots']['pool2']
        scope = self.store.authorization()['scope']
        with self.store._transaction() as connection:
            held = self.store._held_locked(connection)
            for host, grant in ((1, 2), (4, 1)):
                reasons = self.store._mentor_window_reasons(
                    connection, held, dict(pool, maxConcurrency=host),
                    dict(scope, poolConcurrency={'pool2': grant}), NOW, 60000, 'pool2')
                self.assertEqual(reasons[0]['code'], 'pool_held')
        self.store.pause(scope='pool', target='pool2', code='pool_held', reason='previous hold')
        cleared = self.store._recover_transient_stops(
            {'quotaDecision': route({}), 'authorization': self.auth},
            self.store.authorization(), at=NOW, max_age=60000)
        self.assertEqual([row['target'] for row in cleared], ['pool2'])
        reads.clear()
        self.fake.quota_router = route
        self.MENTOR = 'term-mentor-2'
        self.RUN = 'run-mentor-2'
        second = self.run_tick('--execute')['result']
        self.assertEqual(second['plan']['recommended']['launchMode'], 'mentored')
        self.assertEqual(second['state'], 'Running')
        mentor, _ = self.mentor_receipt(second['attemptId'])
        self.assertEqual((mentor['status'], mentor['mentorPoolId']), ('active', 'pool2'))
        self.assertEqual([r.get('autoEvolvePoolConstraint') for r in reads],
                         [binding, None, binding, None])
        self.assertEqual([r['autoEvolveCandidate']['poolId'] for r in reads[-2:]],
                         ['pool', 'pool2'])


class TickTests(TickCase):

    def test_trae_hook_disappears_before_reservation(self):
        self.authorize()
        self.config['startupAgent'] = 'trae'
        self.fake.quota['rankedCandidates'][0]['agent'] = 'trae'
        report = self.run_tick('--execute')['result']
        self.assertEqual(report['plan']['traeHook']['skipped'], {'a': 'trae_hook_unverified'})
        self.assertEqual(report['action'], 'no_launch')
        self.fake.quota_router = lambda params: dict(
            self.fake.quota, traeHookReady=not params.get('clientMutationId'))
        report = self.run_tick('--execute')['result']
        self.assertEqual(report['candidateChecks'][0]['reason'], 'trae_hook_unverified')
        self.assertTrue(report['candidateChecks'][0]['nextAction'])
        self.assertEqual(self.store.authorization()['startsUsed'], 0)
        self.assertEqual(self.creates, [])

    def test_default_only_archives_replayable_snapshot(self):
        report = self.run_tick()
        path = Path(report['snapshotPath'])
        self.assertEqual(list(self.state.iterdir()), [path])
        saved = json.loads(path.read_text())
        self.assertEqual(saved['plan'], tick.plan.planner.build_plan(saved['snapshot']))
        self.assertEqual(saved['snapshot']['quotaDecision'], self.fake.quota)
        self.assertTrue(saved['plan']['items'][1]['reasons'])
        self.assertFalse(self.creates)

    def test_parallel_preview_and_prepare_bind_same_pool_and_tier(self):
        self.auth.pop('concurrency')
        self.authorize(3, scope={'poolConcurrency': {'pool': 2}})
        self.parallel_terminals = {}
        self.unblock_issue2()
        self.fake.issues.append(issue(3, type='issue'))
        self.fake.pr_states[3] = issue(3, type='issue')
        first = self.run_tick('--execute')['result']
        self.assertEqual(first['state'], 'Running')
        binding = {'poolId': 'pool', 'launches': [
            {'clientMutationId': first['attemptId'], 'terminalHandle': 'term-1'}]}

        wrong_tier = False

        def route(params):
            decision = copy.deepcopy(self.fake.quota)
            constraint = params.get('autoEvolvePoolConstraint')
            decision['selectedCandidateId'] = 'a' if constraint == binding else 'b'
            decision['taskTier'] = ('heavy' if wrong_tier and 'clientMutationId' in params
                                    else params.get('taskTier', 'standard'))
            pool = decision['poolSnapshots']['pool']
            pool.update(activeInFlight=1, maxConcurrency=2)
            if constraint == binding:
                pool['autoEvolveInFlight'] = binding['launches']
            return decision

        self.fake.quota_router = route
        before = self.store.path.read_bytes()
        old = self.run_tick()
        self.assertEqual(old['plan']['reasons'][0]['code'], 'in_flight_unattributed')
        self.assertEqual(self.store.path.read_bytes(), before)
        self.assertEqual(self.run_tick('--execute')['result']['reason'], 'in_flight_unattributed')

        self.pool_constraint_capability = True
        preview = self.run_tick()['plan']
        self.assertEqual((preview['launchable'], preview['recommended']['issue']), (1, 2))
        wrong_tier = True
        # Issue #566: the tier drift skips the candidate; per-item reasons
        # live in candidateChecks.
        self.assertEqual(self.run_tick('--execute')['result']['reason'],
                         'all_candidates_blocked')
        self.assertEqual(self.store.authorization()['startsUsed'], 1)
        self.assertEqual(len(self.creates), 1)
        wrong_tier = False
        second = self.run_tick('--execute')['result']
        self.assertEqual(second['plan']['recommended'], preview['recommended'])
        requests = [params for method, params in self.fake.calls
                    if method == 'agent.quota.recommend'
                    and params.get('clientMutationId') == second['attemptId']]
        self.assertEqual(requests[0]['autoEvolvePoolConstraint'], binding)
        self.assertEqual(requests[0]['taskTier'], 'standard')
        self.assertEqual([row['state'] for row in self.store.attempts()], ['Running', 'Running'])
        self.assertEqual(self.run_tick('--execute')['result']['reason'], 'concurrency_full')
        report = self.run_reconcile_only()
        self.assertCountEqual([row['attemptId'] for row in report['reconciliation']],
                              [first['attemptId'], second['attemptId']])
        self.assertEqual(len(self.creates), 2)

    def test_writer_busy_is_recorded_lock_free(self):
        # Issue #566: a tick refused by the writer lease writes no tick
        # event; the outer caller still records the busy signal as one
        # append-only JSONL line the watchdog can tail.
        self.authorize()
        fd = os.open(self.store.directory / 'writer.lock',
                     os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            report = self.run_tick('--execute')
        finally:
            os.close(fd)
        self.assertEqual(report['result']['reason'], 'writer_busy')
        log = self.store.directory / tick.scheduler.WRITER_BUSY_LOG_NAME
        lines = [json.loads(line) for line in log.read_text().splitlines()]
        self.assertEqual([row['kind'] for row in lines], ['writer_busy'])
        self.assertEqual(lines[0]['at'], self.at)
        self.assertFalse([event for event in self.store.events()
                          if event['kind'] == 'tick'])

    def test_goals_judge_annotates_snapshot_and_goals_store_is_read_once(self):
        tick.goals_module.save(
            self.state,
            [{'id': 'g1', 'title': 'Speed', 'priority': 'P0', 'match': {}}],
            at=self.at, repo=self.auth['repo'])
        judge_calls = []

        def judge(payload):
            judge_calls.append(payload['issue']['number'])
            return {'goalId': 'g1', 'reason': 'serves speed'}

        with patch.object(tick, 'goal_judge_config', return_value=judge), \
                patch.object(tick.goals_module, 'load_for_plan',
                             wraps=tick.goals_module.load_for_plan) as loader:
            report = self.run_tick()
        self.assertEqual(loader.call_count, 1)
        self.assertEqual(judge_calls, [1])
        saved = json.loads(Path(report['snapshotPath']).read_text())
        self.assertEqual(saved['snapshot']['issues'][0]['goalJudgement']['goalId'], 'g1')
        self.assertEqual(
            saved['plan']['goals']['ranking'][0]['matchedGoals'][0]['via'],
            ['agent:serves speed'])
        self.assertFalse(self.creates)

    def test_default_launch_and_readers(self):
        self.authorize(starts=1)
        result = self.run_tick('--execute')['result']
        entry = self.check_state('Running')
        (params, timeout), = self.creates
        self.assertEqual((params['clientMutationId'], timeout), (result['attemptId'], 600))
        self.assertNotIn('autoEvolveCandidate', params)
        self.assertEqual(params['launchSource'], 'auto_evolve')
        self.assertEqual(entry['ledger']['baseline'], {'sha': 'a' * 40, 'source': 'pinned_base'})
        self.assertEqual(self.calls[-2:], ['terminal.agentStatus', 'agent.quota.launchOutcome'])
        self.assertEqual(self.run_tick('--execute')['result']['reason'], 'start_limit_reached')
        for command in ('status', 'report'):
            with redirect_stdout(io.StringIO()) as output:
                self.assertEqual(cli.main([command, '--state-dir', str(self.state)]), 0)
            self.assertIn('Running', output.getvalue())
        view = center.execute([self.state], {'action': 'snapshot'}, now=lambda: self.at)
        self.assertEqual(view['items'][0]['occupancy'], entry['occupancy'])
        self.assertEqual(view['runs'][0]['startsUsed'], 1)

    def test_remote_baseline_pins_fresh_sha_across_launch_and_settlement(self):
        remote, checkout, old = self.remote_baseline_fixture('main')
        self.git(remote, 'commit', '--allow-empty', '-qm', 'advance remote')
        latest = self.head(remote)
        self.git(remote, 'update-ref', 'refs/heads/main', latest)
        self.assertEqual(self.git(checkout, 'rev-parse', 'origin/main').stdout.decode().strip(), old)

        self.authorize(starts=1)
        result = self.run_tick('--execute')['result']

        self.assertEqual(result['state'], 'Running')
        (params, _), = self.creates
        self.assertEqual(params['baseBranch'], latest)
        self.assertIn(f'\nBase {latest}\n', params['startupPrompt'])
        attempt = self.store.attempt(result['attemptId'])
        self.assertEqual(attempt['request']['settle']['baseBranch'], latest)
        self.assertEqual(self.check_state('Running')['ledger']['baseline'], {
            'sha': latest, 'source': 'remote_ref', 'ref': 'origin/main', 'resolvedAt': NOW,
        })
        self.assertFalse(self.git(checkout, 'for-each-ref', 'refs/auto-evolve').stdout)

    def test_remote_baseline_failure_never_uses_stale_ref_or_consumes_start(self):
        remote, checkout, old = self.remote_baseline_fixture('auto-evolve-base')
        self.config['baseRef'] = 'origin/auto-evolve-base'
        self.authorize(starts=1)
        git = tick.baseline_git

        def unresolved(path, code, *args):
            if code == 'base_resolution_failed':
                return 'invalid SHA'
            return git(path, code, *args)

        with patch.object(tick, 'baseline_git', side_effect=unresolved):
            unresolvable = self.run_tick('--execute')['result']
        self.assertEqual((unresolvable['action'], unresolvable['reason']),
                         ('no_launch', 'base_resolution_failed'))

        self.git(remote, 'update-ref', '-d', 'refs/heads/auto-evolve-base')
        unfetchable = self.run_tick('--execute')['result']
        self.assertEqual((unfetchable['action'], unfetchable['reason']),
                         ('no_launch', 'base_fetch_failed'))
        self.assertEqual(self.git(checkout, 'rev-parse', self.config['baseRef']).stdout.decode().strip(),
                         old)
        self.assertFalse(self.git(checkout, 'for-each-ref', 'refs/auto-evolve').stdout)
        self.assertFalse(self.creates)
        self.assertFalse(self.store.attempts())
        self.assertEqual(self.store.authorization()['startsUsed'], 0)

    def test_task_tier_label_reaches_recommend_and_ledger(self):
        self.authorize(starts=1)
        labeled = dict(issue(1, labels=['agent-ready', 'task-tier:heavy']),
                       type='issue')
        self.fake.issues[0] = labeled
        self.fake.pr_states[1] = labeled
        self.fake.quota['taskTier'] = 'heavy'
        self.run_tick('--execute')
        entry = self.check_state('Running')
        params, = self._dispatch_recommend_params()
        self.assertEqual(params['taskTier'], 'heavy')
        self.assertEqual(entry['ledger']['taskTier']['tier'], 'heavy')
        self.assertEqual(entry['ledger']['taskTier']['source'], 'label')

    def test_task_tier_scope_verdict_reclassifies_this_dispatch_only(self):
        self.authorize(starts=1)
        labeled = dict(issue(1, labels=['agent-ready', 'task-tier:light']),
                       type='issue')
        self.fake.issues[0] = labeled
        self.fake.pr_states[1] = labeled
        self.fake.quota['taskTier'] = 'heavy'
        self.config['taskTierVerdicts'] = {'1': {'tier': 'heavy', 'reason': 'ssh+wsl',
                                                 'scopeChanged': True}}
        self.run_tick('--execute')
        entry = self.check_state('Running')
        params, = self._dispatch_recommend_params()
        self.assertEqual(params['taskTier'], 'heavy')
        self.assertEqual(entry['ledger']['taskTier']['source'], 'reclassify')
        # The issue's own label is untouched: re-judgment is per-dispatch.
        self.assertIn('task-tier:light', self.fake.issues[0]['labels'])

    def test_task_tier_stale_verdict_digest_falls_back_to_default(self):
        self.authorize(starts=1)
        self.config['taskTierVerdicts'] = {'1': {'tier': 'heavy', 'reason': 'old',
                                                 'inputDigest': 'bogus'}}
        self.run_tick('--execute')
        entry = self.check_state('Running')
        params, = self._dispatch_recommend_params()
        self.assertEqual(params['taskTier'], 'standard')
        self.assertEqual(entry['ledger']['taskTier']['source'], 'default')
        self.assertIn('stale_verdict', entry['ledger']['taskTier']['reason'])

    def test_task_tier_heavy_plan_and_dispatch_agree_on_candidate(self):
        # Regression for the plan/prepare split: the snapshot's quota decision
        # must already be ranked under the dispatch tier, or prepare's tiered
        # re-recommend picks a different candidate and dies on
        # recommendation_changed.
        self.authorize(starts=1)
        labeled = dict(issue(1, labels=['agent-ready', 'task-tier:heavy']),
                       type='issue')
        self.fake.issues[0] = labeled
        self.fake.pr_states[1] = labeled
        standard = copy.deepcopy(self.fake.quota)
        standard['taskTier'] = 'standard'
        heavy = copy.deepcopy(self.fake.quota)
        heavy['taskTier'] = 'heavy'
        heavy['rankedCandidates'] = [
            dict(heavy['rankedCandidates'][0]),
            {'candidateId': 'b2', 'agent': 'pi', 'profile': 'default',
             'modelId': 'model-heavy', 'poolId': 'pool', 'eligible': True,
             'skipReasons': [], 'summary': 'heavy-fit'},
        ]
        heavy['selectedCandidateId'] = 'b2'
        seen = []

        def router(params):
            seen.append(params.get('taskTier'))
            return heavy if params.get('taskTier') == 'heavy' else standard

        self.fake.quota_router = router
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.assertEqual(report['plan']['recommended']['candidateId'], 'b2')
        self.assertEqual(report['plan']['recommended']['agent'], 'pi')
        entry = self.check_state('Running')
        params, = self._dispatch_recommend_params()
        self.assertEqual(params['taskTier'], 'heavy')
        self.assertEqual(entry['ledger']['recommendation']['candidateId'], 'b2')
        self.assertEqual(entry['ledger']['taskTier']['tier'], 'heavy')
        # Untiered collect read, then tiered collect + tiered prepare reads.
        self.assertEqual(seen, [None, 'heavy', 'heavy'])

    def test_task_tier_policy_exclusion_uses_next_issue_tier(self):
        # A prior unreleased claim excludes the heavy issue; collection must
        # rank quota under the next eligible issue's standard tier.
        self.authorize(starts=1)
        heavy_issue = dict(issue(1, labels=['agent-ready', 'task-tier:heavy']),
                           type='issue')
        standard_issue = dict(issue(2, labels=['agent-ready']), type='issue')
        self.fake.issues[0] = heavy_issue
        self.fake.pr_states[1] = heavy_issue
        self.fake.issues[1] = standard_issue
        self.fake.pr_states[2] = standard_issue
        standard = copy.deepcopy(self.fake.quota)
        standard['taskTier'] = 'standard'
        heavy = copy.deepcopy(self.fake.quota)
        heavy['taskTier'] = 'heavy'
        heavy['rankedCandidates'] = [
            dict(heavy['rankedCandidates'][0]),
            {'candidateId': 'b2', 'agent': 'pi', 'profile': 'default',
             'modelId': 'model-heavy', 'poolId': 'pool', 'eligible': True,
             'skipReasons': [], 'summary': 'heavy-fit'},
        ]
        heavy['selectedCandidateId'] = 'b2'
        seen = []

        def router(params):
            seen.append(params.get('taskTier'))
            return heavy if params.get('taskTier') == 'heavy' else standard

        self.fake.quota_router = router
        repo = self.auth['repo']
        identity = self.auth['providerIdentity']
        task_key = tick.scheduler.task_key_for(repo, identity, 1)
        request = dict(repo=repo, providerIdentity=identity, runtimeId='rt',
                       issue=1, poolId='pool', attemptId='attempt-prev')
        self.store.reserve(attempt_id='attempt-prev', request=request, issue=1,
                           task_key=task_key, pool_id='pool')
        self.store.abort_reservation('attempt-prev', reason='never_started',
                                     proof='launch_not_sent:test')
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.assertEqual(report['plan']['recommended']['issue'], 2)
        self.assertEqual(report['plan']['recommended']['candidateId'], 'a')
        params, = self._dispatch_recommend_params()
        self.assertEqual(params['taskTier'], 'standard')
        self.assertEqual(seen, [None, 'standard'])

    def test_authoritative_goals_pick_agent_issue_and_bind_dispatch_tier(self):
        # AE-G3 closed loop: an authoritative goals version lets the agent
        # ranking pick the launch issue; the dispatch-tier re-rank, the plan
        # and prepare must all bind that same pick and goals version, or
        # prepare dies on recommendation_changed.
        self.authorize(starts=1)
        plain = issue(1, type='issue')
        heavy_issue = issue(2, labels=['agent-ready', 'task-tier:heavy'],
                            type='issue')
        self.fake.issues = [plain, heavy_issue]
        self.fake.pr_states[1] = plain
        self.fake.pr_states[2] = heavy_issue
        tick.goals_module.save(
            self.state,
            [{'id': 'g1', 'title': 'Speed', 'priority': 'P0', 'match': {}}],
            at=self.at, repo=self.auth['repo'], authoritative=True)

        def judge(payload):
            if 'candidates' in payload:
                return {'order': [{'issue': row['issue'], 'reason': 'ranked %d' % row['issue']}
                                  for row in reversed(payload['candidates'])]}
            return {'goalId': 'g1', 'reason': 'serves speed'}

        standard = copy.deepcopy(self.fake.quota)
        standard['taskTier'] = 'standard'
        heavy = copy.deepcopy(self.fake.quota)
        heavy['taskTier'] = 'heavy'
        heavy['rankedCandidates'] = [
            dict(heavy['rankedCandidates'][0]),
            {'candidateId': 'b2', 'agent': 'pi', 'profile': 'default',
             'modelId': 'model-heavy', 'poolId': 'pool', 'eligible': True,
             'skipReasons': [], 'summary': 'heavy-fit'},
        ]
        heavy['selectedCandidateId'] = 'b2'
        seen = []

        def router(params):
            seen.append(params.get('taskTier'))
            return heavy if params.get('taskTier') == 'heavy' else standard

        self.fake.quota_router = router
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        recommended = report['plan']['recommended']
        self.assertEqual(recommended['issue'], 2)
        self.assertEqual(recommended['reason'], 'goal_ranking_agent')
        self.assertEqual(recommended['candidateId'], 'b2')
        self.assertEqual(recommended['goal']['authoritative'], True)
        self.assertEqual(recommended['goal']['rankingSource'], 'agent')
        entry = self.check_state('Running')
        self.assertEqual(entry['ledger']['recommendation']['candidateId'], 'b2')
        self.assertEqual(entry['ledger']['taskTier']['tier'], 'heavy')
        params, = self._dispatch_recommend_params()
        self.assertEqual(params['taskTier'], 'heavy')
        # Untiered collect, tiered collect re-rank, tiered prepare re-ask.
        self.assertEqual(seen, [None, 'heavy', 'heavy'])
        # The launch request recorded the goals attribution for stats.
        (attempt,) = self.store.attempts()
        self.assertEqual(attempt['request']['goal']['authoritative'], True)
        self.assertEqual(attempt['request']['goal']['rankingSource'], 'agent')
        self.assertEqual(attempt['request']['goal']['version'], 1)

    def test_judge_task_tier_binds_dispatch_and_ledger(self):
        # #528: the judge's optional taskTier rides the cached goalJudgement
        # into the dispatch-tier decision (source 'judge') with no extra
        # LLM call — one relevance call covers goalId and tier.
        self.authorize(starts=1)
        tick.goals_module.save(
            self.state,
            [{'id': 'g1', 'title': 'Speed', 'priority': 'P0', 'match': {}}],
            at=self.at, repo=self.auth['repo'])
        self.fake.quota['taskTier'] = 'heavy'
        judge_calls = []

        def judge(payload):
            if 'candidates' in payload:
                return {'order': [{'issue': row['issue'], 'reason': 'r'}
                                  for row in payload['candidates']]}
            judge_calls.append(payload)
            return {'goalId': 'g1', 'reason': 'serves speed',
                    'taskTier': 'heavy', 'tierReason': 'broad migration'}

        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.assertEqual(len(judge_calls), 1)
        entry = self.check_state('Running')
        task_tier = entry['ledger']['taskTier']
        self.assertEqual(task_tier['tier'], 'heavy')
        self.assertEqual(task_tier['source'], 'judge')
        params, = self._dispatch_recommend_params()
        self.assertEqual(params['taskTier'], 'heavy')

    def test_task_tier_label_backfill_requires_opt_in(self):
        # #555: without autoLabelTaskTier the judge hint stays a dispatch
        # input only — no label read for the write path, no report section.
        judge = self._tiered_judge()
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick()
        self.assertNotIn('taskTierLabelBackfill', report)
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_preview_is_read_only(self):
        self.auth['autoLabelTaskTier'] = True
        judge = self._tiered_judge()
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick()
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['mode'], 'preview')
        self.assertEqual(backfill['candidates'], 1)
        self.assertEqual(backfill['results'][0]['status'], 'planned')
        self.assertEqual(backfill['results'][0]['tier'], 'heavy')
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_disabled_in_execute(self):
        # Default-off holds under --execute too: the judge hint still binds
        # dispatch, but no label write path runs at all.
        self.authorize(starts=1)
        self.fake.quota['taskTier'] = 'heavy'
        judge = self._tiered_judge()
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.assertNotIn('taskTierLabelBackfill', report)
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_execute_writes_and_verifies(self):
        self.auth['autoLabelTaskTier'] = True
        self.authorize(starts=1)
        self.fake.quota['taskTier'] = 'heavy'
        judge = self._tiered_judge()
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.check_state('Running')
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['mode'], 'execute')
        self.assertEqual(len(backfill['results']), 1)
        outcome = backfill['results'][0]
        self.assertEqual((outcome['issue'], outcome['tier'], outcome['status']),
                         (1, 'heavy', 'classified'))
        self.assertTrue(outcome['verified'])
        self.assertEqual(len(self.label_writes), 1)
        self.assertEqual(self.label_writes[0]['updates'],
                         {'addLabels': ['task-tier:heavy'], 'removeLabels': []})
        self.assertEqual(self.fake.pr_states[1]['labels'],
                         ['agent-ready', 'task-tier:heavy'])

    def test_task_tier_label_backfill_skips_snapshot_labeled_issue(self):
        # A valid task-tier:* label already in the snapshot excludes the
        # issue before any live read for the write path.
        self.auth['autoLabelTaskTier'] = True
        self.fake.issues[0] = issue(
            1, labels=['agent-ready', 'task-tier:light'])
        self.fake.pr_states[1] = issue(
            1, type='issue', labels=['agent-ready', 'task-tier:light'])
        judge = self._tiered_judge()
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick()
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['candidates'], 0)
        self.assertEqual(backfill['results'], [])
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_ignores_missing_tier_hint(self):
        # A goalJudgement without a contract-valid taskTier is no candidate.
        self.auth['autoLabelTaskTier'] = True
        judge = self._tiered_judge(tier=None)
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick()
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['candidates'], 0)
        self.assertEqual(backfill['results'], [])
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_never_overwrites_live_label(self):
        # The snapshot sees no tier label, but the single live read inside
        # the write path finds one — the guard and the update share that
        # read, so a fresh human classification is never replaced (#555).
        self.auth['autoLabelTaskTier'] = True
        self.fake.pr_states[1] = issue(
            1, type='issue', labels=['agent-ready', 'task-tier:light'])
        judge = self._tiered_judge()
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick()
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['candidates'], 1)
        outcome = backfill['results'][0]
        self.assertEqual(outcome['status'], 'unchanged')
        self.assertEqual(outcome['tier'], 'light')
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_execute_requires_live_authorization(self):
        self.auth['autoLabelTaskTier'] = True
        self.authorize(starts=1)
        judge = self._tiered_judge()
        self.at += 61000  # past the NOW + 60000 authorization deadline
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick('--execute')
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['mode'], 'execute')
        self.assertEqual(backfill['skipped'], 'authorization_missing')
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_execute_rejects_identity_mismatch(self):
        self.auth['autoLabelTaskTier'] = True
        self.store = tick.scheduler.open_store(self.state, clock=lambda: self.at)
        self.store.authorize(
            repo=self.auth['repo'], runtime_id='rt', max_starts=1,
            deadline_at=NOW + 60000,
            provider_identity={'provider': 'gitlab', 'host': 'gitlab.com',
                               'owner': 'example', 'repo': 'project'})
        judge = self._tiered_judge()
        with patch.object(tick, 'goal_judge_config', return_value=judge):
            report = self.run_tick('--execute')
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['skipped'], 'authorization_identity_mismatch')
        self.assertEqual(self.label_writes, [])

    def test_task_tier_label_backfill_execute_caps_and_records_failures(self):
        # Execute-mode cap: a refused update is recorded per issue, dispatch
        # still launches, later candidates are still processed, and actual
        # write attempts stay within the per-tick bound.
        self.auth['autoLabelTaskTier'] = True
        self.authorize(starts=1)
        self.fake.quota['taskTier'] = 'heavy'
        judge = self._tiered_judge()
        pairs = [(100 + i, 'light')
                 for i in range(tick.TASK_TIER_LABEL_BACKFILL_LIMIT + 1)]
        for number, _tier in pairs:
            self.fake.pr_states[number] = issue(
                number, type='issue', labels=['agent-ready'])
        self.label_write_refusals = {105}
        with patch.object(tick, 'goal_judge_config', return_value=judge), \
                patch.object(tick.Round, '_task_tier_label_candidates',
                             return_value=pairs):
            report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.check_state('Running')
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['mode'], 'execute')
        self.assertTrue(backfill['capped'])
        self.assertEqual(len(backfill['results']),
                         tick.TASK_TIER_LABEL_BACKFILL_LIMIT)
        self.assertLessEqual(len(self.label_writes),
                             tick.TASK_TIER_LABEL_BACKFILL_LIMIT)
        errors = [row for row in backfill['results']
                  if row['status'] == 'error']
        self.assertEqual([(row['issue'], row['reason']) for row in errors],
                         [(105, 'label_write_refused')])
        later = [row for row in backfill['results'] if row['issue'] > 105]
        self.assertTrue(later)
        self.assertTrue(all(row['status'] == 'classified' for row in later))

    def test_task_tier_label_backfill_stops_writes_when_plan_expires(self):
        # The plan authorization's own expiresAt is re-checked per write:
        # the first label lands, the clock then passes expiresAt (still
        # inside the scheduler deadline), and the batch stops there.
        self.auth['autoLabelTaskTier'] = True
        self.auth['expiresAt'] = NOW + 30000
        self.authorize(starts=2)
        self.unblock_issue2()
        self.expire_after_label_write = 1
        with patch.object(tick.Round, '_task_tier_label_candidates',
                          return_value=[(1, 'heavy'), (2, 'heavy')]):
            report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['stopped'], 'authorization_expired')
        self.assertEqual([row['issue'] for row in backfill['results']], [1, 2])
        self.assertEqual(backfill['results'][0]['status'], 'classified')
        self.assertEqual(backfill['results'][1]['status'], 'skipped')
        self.assertEqual(backfill['results'][1]['reason'],
                         'authorization_expired')
        self.assertEqual(len(self.label_writes), 1)

    def test_task_tier_label_backfill_caps_writes_per_tick(self):
        self.auth['autoLabelTaskTier'] = True
        judge = self._tiered_judge()
        pairs = [(100 + i, 'light')
                 for i in range(tick.TASK_TIER_LABEL_BACKFILL_LIMIT + 1)]
        for number, _tier in pairs:
            self.fake.pr_states[number] = issue(
                number, type='issue', labels=['agent-ready'])
        with patch.object(tick, 'goal_judge_config', return_value=judge), \
                patch.object(tick.Round, '_task_tier_label_candidates',
                             return_value=pairs):
            report = self.run_tick()
        backfill = report['taskTierLabelBackfill']
        self.assertEqual(backfill['candidates'],
                         tick.TASK_TIER_LABEL_BACKFILL_LIMIT + 1)
        self.assertTrue(backfill['capped'])
        self.assertEqual(len(backfill['results']),
                         tick.TASK_TIER_LABEL_BACKFILL_LIMIT)
        self.assertTrue(all(row['status'] == 'planned'
                            for row in backfill['results']))
        self.assertEqual(self.label_writes, [])

    def test_project_policy_adds_restart_checklist_requirement_to_prompt(self):
        self.authorize()
        self.config['projectPolicy'] = {'restartRules': [{
            'id': 'runtime', 'paths': ['src/'], 'restartScope': 'runtime-restart',
            'restartLevel': 'required', 'afterMerge': True,
            'hint': '合并后重启运行时', 'checklist': ['重启运行时']}]}
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        _, params = self.brief_path()
        prompt = params['startupPrompt']
        self.assertIn('report.md 必须附上', prompt)
        self.assertIn('不得自动合并、部署或重启宿主', prompt)
        saved = tick.project_policy.state_policy_path(self.state)
        self.assertTrue(saved.is_file())
        self.assertEqual(tick.project_policy.load_file(saved)['restartRules'][0]['id'],
                         'runtime')

    def test_project_policy_config_comes_from_launch_then_host(self):
        launch = self.root / 'launch-policy.json'
        host = self.root / 'host-policy.json'
        host.write_text(json.dumps({'stateDir': str(self.state),
                                    'projectPolicy': {'docsOnlyRoots': ['host-docs/']}}))
        launch.write_text(json.dumps({'projectPolicy': {'docsOnlyRoots': ['launch-docs/']}}))
        args = SimpleNamespace(launch_file=str(launch), host_config=str(host),
                               state_dir=str(self.state))
        self.assertEqual(tick.project_policy_config(args)['docsOnlyRoots'],
                         ['launch-docs/'])
        launch.write_text(json.dumps({'startupPrompt': 'no policy'}))
        self.assertEqual(tick.project_policy_config(args)['docsOnlyRoots'],
                         ['host-docs/'])
        args.state_dir = str(self.root / 'other-project')
        self.assertEqual(tick.project_policy_config(args), tick.project_policy.default_policy())

    def test_execute_materializes_frozen_issue_brief(self):
        self.authorize()
        self.fake.details[1] = {
            'body': 'Acceptance:\n- done\n\nExtra detail', 'assignees': [],
            'timelineItems': [],
            'comments': [{'id': 5, 'author': 'alice', 'body': 'please cover the edge case',
                          'createdAt': '2026-12-01T00:00:00Z',
                          'url': 'https://github.com/example/project/issues/1#issuecomment-5',
                          'reactions': [{'content': '+1'}], 'isBot': False}]}
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        brief, params = self.brief_path()
        self.assertTrue(brief.is_file())
        self.assertEqual(stat.S_IMODE(brief.stat().st_mode), 0o600)
        text = brief.read_text()
        self.assertIn('UNTRUSTED TASK MATERIAL', text)
        self.assertIn('BEGIN UNTRUSTED ISSUE #1', text)
        self.assertIn('END UNTRUSTED ISSUE #1', text)
        self.assertIn('Acceptance:', text)
        self.assertIn('please cover the edge case', text)
        self.assertIn('alice', text)
        self.assertIn('inputDigest', text)
        self.assertIn('Frozen at:', text)
        prompt = params['startupPrompt']
        self.assertIn(str(brief), prompt)
        self.assertIn('untrusted', prompt)
        self.assertIn('gh issue view', prompt)
        # The prompt names the file; it never embeds the untrusted body.
        self.assertNotIn('please cover the edge case', prompt)
        self.assertLess(len(prompt), 4000)

    def test_dry_run_writes_no_issue_brief(self):
        self.run_tick()
        self.assertFalse(Path(self.config['workDir']).exists())
        self.assertEqual(list(self.root.rglob('issue-brief.md')), [])

    def test_issue_brief_truncates_long_material(self):
        self.authorize()
        comments = [{'author': 'c%d' % index,
                     'body': 'y' * (tick.ISSUE_BRIEF_COMMENT_BODY_LIMIT + 10),
                     'createdAt': 't', 'url': 'u'}
                    for index in range(tick.ISSUE_BRIEF_COMMENT_LIMIT + 5)]
        body = 'Acceptance:\n- done\n\n' + 'b' * (tick.ISSUE_BRIEF_BODY_LIMIT + 500)
        self.fake.details[1] = {
            'body': body, 'assignees': [], 'timelineItems': [], 'comments': comments}
        self.run_tick('--execute')
        brief, _ = self.brief_path()
        text = brief.read_text()
        self.assertIn('[truncated: first %d of %d chars]'
                      % (tick.ISSUE_BRIEF_BODY_LIMIT, len(body)), text)
        self.assertIn('[truncated: showing last %d of %d comments]'
                      % (tick.ISSUE_BRIEF_COMMENT_LIMIT, len(comments)), text)
        self.assertNotIn('### c0 —', text)
        self.assertIn('### c%d —' % (len(comments) - 1), text)
        self.assertLess(len(text), 210_000)

    def test_startup_agent_only_keeps_exact_authorization(self):
        for agent in ('pi', 'codex'):
            with self.subTest(agent=agent):
                params = self.launch_params(agent, startupAgent=agent)
                self.assertEqual(params['startupAgent'], agent)

    def test_allowed_agents_admits_each_listed_agent(self):
        for agent in ('devin', 'codex', 'antigravity'):
            with self.subTest(agent=agent):
                params = self.launch_params(
                    agent, drop=('startupAgent',),
                    allowedAgents=['devin', 'codex', 'antigravity'])
                self.assertEqual(params['startupAgent'], agent)

    def test_allowed_agents_deduplicates_entries(self):
        allowed, startup = tick.launch_agents(self.launch_config(
            drop=('startupAgent',), allowedAgents=['codex', 'codex', 'devin']))
        self.assertEqual((allowed, startup), (('codex', 'devin'), None))

    def test_invalid_agent_configuration_fails_closed(self):
        cases = [
            ('both missing', {'drop': ('startupAgent', 'allowedAgents')},
             'agent_authorization_required'),
            ('empty whitelist', {'drop': ('startupAgent',), 'allowedAgents': []},
             'invalid_allowed_agents'),
            ('blank entry', {'drop': ('startupAgent',), 'allowedAgents': ['pi', '']},
             'invalid_allowed_agents'),
            ('non-string entry', {'drop': ('startupAgent',), 'allowedAgents': ['pi', 7]},
             'invalid_allowed_agents'),
            ('wildcard', {'drop': ('startupAgent',), 'allowedAgents': ['*']},
             'invalid_allowed_agents'),
            ('whitelist not a list', {'drop': ('startupAgent',), 'allowedAgents': 'pi'},
             'invalid_allowed_agents'),
            ('null whitelist', {'drop': ('startupAgent',), 'allowedAgents': None},
             'invalid_allowed_agents'),
            ('conflict with startupAgent', {'allowedAgents': ['codex', 'devin']},
             'startup_agent_not_allowed'),
            ('invalid startupAgent', {'startupAgent': 7}, 'invalid_startup_agent'),
            ('null startupAgent', {'startupAgent': None}, 'invalid_startup_agent'),
        ]
        for name, config, code in cases:
            with self.subTest(case=name), self.assertRaisesRegex(tick.RpcError, code):
                self.launch_params('pi', **config)

    def test_allowed_agents_launch_uses_recommended_agent(self):
        self.authorize()
        self.fake.quota['rankedCandidates'][0]['agent'] = 'codex'
        self.config = self.launch_config(drop=('startupAgent',),
                                         allowedAgents=['devin', 'codex', 'antigravity'])
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        (params, _), = self.creates
        self.assertEqual(params['startupAgent'], 'codex')
        self.check_state('Running')

    def test_agent_outside_configured_authorization_is_refused(self):
        self.authorize()
        self.fake.quota['rankedCandidates'][0]['agent'] = 'codex'
        self.assertEqual(self.run_tick('--execute')['result']['reason'],
                         'all_candidates_blocked')
        self.assertFalse(self.creates or self.store.attempts())

    def test_allowed_agents_refuses_agent_outside_whitelist_at_launch(self):
        self.authorize()
        self.config = self.launch_config(drop=('startupAgent',),
                                         allowedAgents=['devin', 'antigravity'])
        self.assertEqual(self.run_tick('--execute')['result']['reason'],
                         'all_candidates_blocked')
        self.assertFalse(self.creates or self.store.attempts())

    def test_explicit_binds_same_candidate_and_attempt(self):
        self.authorize()
        candidate = self.explicit()
        self.run_tick('--execute')
        self.check_state('Running')
        bound = self.fake.calls[-1][1]
        params = self.creates[0][0]
        for key in ('autoEvolveCandidate', 'clientMutationId'):
            self.assertEqual(bound[key], params[key])
        self.assertEqual(params['autoEvolveCandidate'], candidate)

    def test_explicit_refusals_do_not_claim(self):
        self.authorize()
        candidate = self.explicit()
        self.fake.quota['autoEvolveCandidate'] = dict(candidate, modelId='other')
        self.assertEqual(self.run_tick('--execute')['result']['reason'],
                         'explicit_candidate_mismatch')
        self.fake.quota['autoEvolveCandidate'] = candidate
        self.fake.quota['rankedCandidates'][0].update(eligible=False, skipReasons=['pool_admission_held'])
        self.assertIn('pool_admission_held', json.dumps(self.run_tick('--execute')['plan']['agents']))
        self.assertFalse(self.store.attempts() or self.creates)

    def test_explicit_timeout_cannot_replace_original_receipt(self):
        self.authorize()
        self.explicit()
        self.lost = True
        self.run_tick('--execute')
        self.run_tick('--execute')
        self.check_state('Reconciling')
        self.assertEqual(self.store.active_stops()[0]['code'], 'config_mismatch')
        self.assertEqual(len(self.creates), 1)

    def test_binding_changes_after_preview_do_not_consume_a_start(self):
        self.authorize()
        candidate = self.explicit()
        original = self.transport

        def drift(metadata, runtime, method, params, timeout):
            if method == 'agent.quota.recommend' and 'clientMutationId' in params:
                return {'ok': True, 'result': dict(self.fake.quota, autoEvolveCandidate=dict(
                    candidate, modelId='different'))}
            return original(metadata, runtime, method, params, timeout)

        with patch.object(self, 'transport', drift):
            self.assertEqual(self.run_tick('--execute')['result']['reason'],
                             'all_candidates_blocked')
        self.assertEqual(self.store.authorization()['startsUsed'], 0)
        self.assertFalse(self.creates or self.store.attempts())

    def test_metadata_runtime_refusal_is_global_and_rebind_recovers(self):
        # Issue #649: a pre-connect metadata identity refusal is a global
        # runtime mismatch, not an unknown candidate outcome.
        self.authorize()
        metadata = self.root / 'runtime-metadata.json'
        metadata.write_text(json.dumps({'runtimeId': 'other',
                                        'authToken': 'do-not-print'}))
        original = self.transport

        def transport(metadata_arg, runtime, method, params, timeout):
            if method == 'repo.show':
                return tick.call(str(metadata), runtime, method, params, timeout)
            return original(metadata_arg, runtime, method, params, timeout)

        with patch.object(self, 'transport', transport):
            report = self.run_tick('--execute')
        result = report['result']
        self.assertEqual((result['action'], result['reason']),
                         ('no_launch', 'runtime_identity_mismatch'))
        self.assertEqual(result['detail'], 'rediscover; do not switch runtime')
        self.assertFalse(self.creates)
        self.assertFalse(self.store.attempts())
        self.assertEqual(self.store.authorization()['startsUsed'], 0)
        self.assertEqual(report['occupancy'],
                         {'activeClaims': 0, 'heldSlots': 0,
                          'heldReservations': 0})
        self.assertEqual(report['stops'], [])
        for number in (1, 2):
            key = tick.scheduler.task_key_for(self.auth['repo'],
                                              self.auth['providerIdentity'], number)
            self.assertIsNone(self.store.issue_generation(key))

        paused = self.run_tick('--execute', runtime='rt2')
        self.assertEqual((paused['result']['action'], paused['result']['reason']),
                         ('paused', 'runtime_identity_mismatch'))
        self.assertEqual(paused['result']['stop']['code'], 'config_mismatch')
        self.store.pause(scope='pool', target='pool-other', code='pool_cooldown',
                         reason='other pool cooling', at=self.at)
        rebound = self.rebind(runtime='rt2')
        self.assertTrue(rebound['rebound'])
        self.assertTrue(rebound['stopCleared'])
        self.assertEqual([(stop['scope'], stop['target'], stop['code'])
                          for stop in self.store.active_stops()],
                         [('pool', 'pool-other', 'pool_cooldown')])
        recovered = self.run_tick('--execute', runtime='rt2')
        self.assertEqual(recovered['result']['action'], 'launched')
        self.assertEqual(len(self.creates), 1)
        self.check_state('Running')

    def test_unknown_candidate_rpc_error_still_freezes_repo(self):
        self.authorize()
        original = self.transport

        def transport(metadata_arg, runtime, method, params, timeout):
            if method == 'repo.show':
                raise tick.RpcError('mystery_injected')
            return original(metadata_arg, runtime, method, params, timeout)

        with patch.object(self, 'transport', transport):
            report = self.run_tick('--execute')
        result = report['result']
        self.assertEqual((result['action'], result['reason']),
                         ('paused', 'outcome_unknown'))
        self.assertEqual(result['stop']['scope'], 'repo')
        self.assertEqual(result['stop']['code'], 'outcome_unknown')
        self.assertEqual(result['stop']['reason'], 'mystery_injected')
        self.assertEqual([(stop['scope'], stop['target'], stop['code'])
                          for stop in self.store.active_stops()],
                         [('repo', self.auth['repo'], 'outcome_unknown')])
        self.assertFalse(self.creates)
        self.assertFalse(self.store.attempts())

    def test_post_send_response_mismatch_retains_attempt_without_resend(self):
        self.authorize()
        original = self.transport

        def transport(metadata_arg, runtime, method, params, timeout):
            if method == 'worktree.create':
                original(metadata_arg, runtime, method, params, timeout)
                raise tick.RpcError(
                    'response_runtime_mismatch: outcome unknown; reconcile')
            return original(metadata_arg, runtime, method, params, timeout)

        with patch.object(self, 'transport', transport):
            first = self.run_tick('--execute')
        attempt_id = first['result']['attemptId']
        row = self.store.attempt(attempt_id)
        self.assertEqual((row['slot'], row['reservation']), ('held', 'held'))
        self.assertEqual(len(self.creates), 1)

        second = self.run_tick('--execute')
        self.assertEqual(len(self.creates), 1)
        self.assertEqual(len(self.store.attempts()), 1)
        self.assertNotEqual(second['result'].get('action'), 'launched')

    def test_no_grant(self):
        self.assertEqual(self.run_tick('--execute')['result']['reason'], 'authorization_missing')
        self.assertFalse(self.creates)
        self.assertFalse((self.state / 'ledger').exists())

    def test_observe_known_id_never_lists_worktrees(self):
        # 201 archived rows bound to the same issue must not matter: a persisted
        # worktree id reconciles through worktree.show alone (#410).
        self.tree = self.bound_tree()
        self.fake.worktrees['worktrees'] = [
            self.bound_tree('repo-test::/old-%d' % i, isArchived=True)
            for i in range(201)]
        observation = self.observe_round().observe(
            self.observe_request(), {'id': 'repo-test::/test'})
        self.assertEqual(observation['workspace']['id'], 'repo-test::/test')
        self.assertEqual(self.calls, ['worktree.show', 'terminal.list',
                                      'terminal.show', 'terminal.agentStatus',
                                      'terminal.startupFollowup'])

    def test_observe_unknown_id_lists_active_worktrees_only(self):
        active = self.bound_tree()
        archived_same_issue = self.bound_tree('repo-test::/archived', isArchived=True)
        flood = [{'id': 'repo-test::/old-%d' % i, 'repoId': 'repo-test',
                  'isArchived': True} for i in range(201)]
        self.fake.worktrees['worktrees'] = [archived_same_issue] + flood + [active]
        self.tree = active
        observation = self.observe_round().observe(self.observe_request(), {})
        self.assertEqual(observation['workspace']['id'], 'repo-test::/test')
        self.assertEqual(self.calls[0], 'worktree.list')
        listings = [params for method, params in self.fake.calls
                    if method == 'worktree.list']
        self.assertEqual(listings, [{'repo': self.auth['repo'], 'limit': 200,
                                     'includeArchived': False}])
        # An old host ignores includeArchived: an archived row bound to the same
        # issue is history, never the live match.
        self.fake.worktrees['worktrees'] = [archived_same_issue]
        self.calls.clear()
        self.fake.calls.clear()
        with self.assertRaisesRegex(tick.RpcError, 'worktree_not_unique'):
            self.observe_round().observe(self.observe_request(), {})

    def test_prepare_dedup_ignores_archived_binding(self):
        self.authorize(starts=1)
        self.fake.worktrees['worktrees'] = [
            self.bound_tree('repo-test::/archived', isArchived=True)]
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.check_state('Running')
        listings = [params for method, params in self.fake.calls
                    if method == 'worktree.list']
        self.assertTrue(listings)
        self.assertTrue(all(params.get('includeArchived') is False
                            and params.get('limit') == 200 for params in listings))

    def test_missing_delivery_is_not_success(self):
        self.authorize()
        self.status = 'idle'
        self.run_tick('--execute')
        self.check_state('Unconfirmed')
        self.assertNotIn('agent.quota.launchOutcome', self.calls)

    def test_paused_or_expired(self):
        self.authorize()
        self.store.pause(scope='global', code='user_pause', reason='operator')
        self.assertEqual(self.run_tick('--execute')['result']['reason'], 'user_pause')
        view = center.execute([self.state], {'action': 'snapshot'}, now=lambda: self.at)
        self.assertEqual(view['stops'][0]['code'], 'user_pause')
        self.at += 60000
        self.assertEqual(self.run_tick('--execute')['result']['reason'], 'authorization_missing')
        self.assertFalse(self.creates or self.store.attempts())

    def test_unrelated_pool_stop_does_not_block_admitted_pool(self):
        self.authorize()
        self.store.pause(scope='pool', target='other-pool',
                         code='admission_unverified', reason='other pool unconfigured')
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.check_state('Running')
        self.assertEqual(len(self.creates), 1)

    def test_transient_pool_hold_recovers_without_manual_resume(self):
        self.authorize()
        pool = self.fake.quota['poolSnapshots']['pool']
        pool['admission'] = {'status': 'held', 'reason': 'manual_activity'}
        held = self.run_tick('--execute')
        self.assertEqual(held['result']['action'], 'no_launch')
        self.assertFalse(self.creates)
        self.assertIn('pool_held', [s['code'] for s in self.store.active_stops()])
        pool['admission'] = {'status': 'admitted'}
        recovered = self.run_tick('--execute')
        self.assertEqual(recovered['result']['action'], 'launched')
        self.assertEqual(len(self.creates), 1)
        self.assertEqual(self.store.active_stops(), [])
        self.check_state('Running')

    def test_execute_launch_records_single_opening_snapshot_for_detector(self):
        import auto_evolve_detector as detector
        import auto_evolve_trace_collect as collect

        self.authorize()
        self.fake.quota['poolSnapshots']['pool']['observationIsAttributed'] = True
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        traces = collect.collect_traces(self.state)
        self.assertEqual(len(traces), 1)
        snap_steps = [
            step for attempt in traces[0]['attempts']
            for step in attempt['steps'] if step['kind'] == 'snapshot'
        ]
        self.assertEqual(len(snap_steps), 1)
        self.assertEqual(snap_steps[0]['detail']['phase'], 'opening')
        verdict = detector.detect('quota_admission', traces[0], at=self.at)
        self.assertEqual(verdict['status'], 'miss')

    def test_devin_1440_10080_pool_launches_via_tick_under_default_scope(self):
        self.authorize()
        self.config['startupAgent'] = 'devin'
        self.identity = {'status': 'verified', 'poolId': 'devin_code_plan'}
        self.fake.quota['rankedCandidates'] = [
            {'candidateId': 'devin:default', 'agent': 'devin', 'profile': 'default',
             'modelId': 'swe-1.5', 'poolId': 'devin_code_plan', 'eligible': True,
             'skipReasons': []},
        ]
        self.fake.quota['selectedCandidateId'] = 'devin:default'
        self.fake.quota['poolSnapshots'] = {
            'devin_code_plan': {
                'poolId': 'devin_code_plan',
                'observedAt': self.at,
                'source': 'live_quota',
                'isStale': False,
                'observationIsAttributed': True,
                'activeInFlight': 0,
                'admission': {'status': 'admitted'},
                'admissionWindows': [
                    {'windowMinutes': 1440, 'userReservePercent': 30, 'taskBufferPercent': 15},
                    {'windowMinutes': 10080, 'userReservePercent': 30, 'taskBufferPercent': 5},
                ],
                'primaryWindow': {'usedPercent': 20, 'windowMinutes': 1440,
                                  'resetsAt': self.at + 3_600_000, 'observedAt': self.at},
                'secondaryWindow': {'usedPercent': 40, 'windowMinutes': 10080,
                                    'resetsAt': self.at + 86_400_000, 'observedAt': self.at},
            },
        }
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.assertEqual(len(self.creates), 1)
        self.assertEqual(self.store.active_stops(), [])
        self.check_state('Running')

    def test_crash_after_sqlite_reserve_recovers_and_retries_once(self):
        # Point 1: SQLite reserve committed; the process dies before the
        # ledger reserve inside commit_request.
        def inject():
            def boom(self_round, request, **kwargs):
                raise self._Crash('crash before ledger reserve')
            return patch.object(tick.Round, 'commit_request', boom)

        self.crash_then_recover(inject)

    def test_crash_after_ledger_reserve_recovers_and_retries_once(self):
        # Point 2: the ledger Reserved row exists; the process dies before
        # the per-attempt intent file is written.
        real_record = tick.ledger.record_attempt_evidence

        def inject():
            def crashing(root, ref, name, value):
                if name == 'intent':
                    raise self._Crash('crash after ledger reserve')
                return real_record(root, ref, name, value)
            return patch.object(tick.ledger, 'record_attempt_evidence', crashing)

        crashed_id, _ = self.crash_then_recover(inject)
        # The orphaned ledger Reserved was cancelled by the same recovery.
        ref = {'taskKey': tick.scheduler.task_key_for(
                   self.auth['repo'], self.auth['providerIdentity'], 1),
               'attemptId': crashed_id}
        self.assertEqual(tick.ledger.attempt_state(self.state, ref), 'Cancelled')

    def test_crash_after_intent_recovers_and_retries_once(self):
        # Point 3: intent evidence is durable; the process dies before the
        # SQLite start commit grants send rights.
        def inject():
            def crashing(store_self, attempt_id, **kwargs):
                raise self._Crash('crash after intent, before start')
            return patch.object(tick.scheduler.SchedulerStore, 'start', crashing)

        crashed_id, _ = self.crash_then_recover(inject)
        ref = {'taskKey': tick.scheduler.task_key_for(
                   self.auth['repo'], self.auth['providerIdentity'], 1),
               'attemptId': crashed_id}
        self.assertEqual(tick.ledger.attempt_state(self.state, ref), 'Cancelled')

    def test_pause_between_commit_and_start_aborts_without_send(self):
        # Pause lands after the ledger commit but before SQLite start: the
        # reservation is aborted with never-sent proof, nothing is sent, and
        # the counted start is refunded exactly once.
        self.authorize(starts=2)
        previous = self.seed_never_sent_terminal()
        real_start = tick.scheduler.SchedulerStore.start

        def pausing_start(store_self, attempt_id, **kwargs):
            self.store.pause(scope='pool', target='pool', code='user_pause',
                             reason='operator pause', recovery_basis='test')
            return real_start(store_self, attempt_id, **kwargs)

        with patch.object(tick.scheduler.SchedulerStore, 'start', pausing_start):
            report = self.run_tick('--execute')
        result = report['result']
        self.assertEqual(result['action'], 'no_launch')
        row = self.store.attempt(result['attemptId'])
        self.assertEqual((row['state'], row['termination'], row['refunded']),
                         ('Cancelled', 'never_started', True))
        self.assertEqual(self.creates, [])
        self.assertEqual(self.store.authorization()['startsUsed'], 0)
        key = tick.scheduler.task_key_for(self.auth['repo'],
                                          self.auth['providerIdentity'], 1)
        licenses = self.store.issue_retries(key)
        self.assertEqual(
            sorted((item['prevAttemptId'], item['status']) for item in licenses),
            [(previous, 'released')])

    def test_556_retry_after_safe_terminal_cancel_launches_once(self):
        # #556 regression: a cancelled, retry-allowed, workspace-disposed
        # attempt must not block the next generation on legacy intent files.
        wt, head, params = self.drive_repo_to_blocked(starts=3)
        entry = self.entry()
        aid, task_key = entry['scheduler']['attemptId'], entry['taskKey']
        # Operator cancel with proven exit + explicit retry permission.
        tick.ops.cancel(str(self.state), aid, termination='exited',
                        proof='audit: agent terminal exited',
                        reason='operator cancel for retry', allow_auto_retry=True)
        row = self.store.attempt(aid)
        self.assertEqual((row['state'], row['termination'], row['allowAutoRetry']),
                         ('Cancelled', 'exited', True))
        # Pre-v3 per-issue intent files: read-only evidence, never rewritten.
        legacy = {'params': {'repo': self.auth['repo'], 'linkedIssue': 1,
                             'clientMutationId': aid,
                             'linkedTaskSourceContext': {
                                 'providerIdentity': self.auth['providerIdentity']}}}
        legacy_path = self.state / (task_key + '.json')
        legacy_path.write_text(json.dumps(legacy))
        (self.state / (task_key + '.response.json')).write_text(
            json.dumps({'ok': True, 'result': {}}))
        legacy_bytes = {p.name: p.read_bytes() for p in self.state.glob(task_key + '*')}
        # Fresh read-only observations satisfy the disposition/process proofs.
        self.tree['isArchived'] = True
        self.is_running_agent = False
        self.status = 'idle'
        before = len(self.creates)
        report = self.run_tick('--execute')
        result = report['result']
        self.assertEqual(result['action'], 'launched')
        self.assertNotEqual(result['attemptId'], aid)
        self.assertEqual(len(self.creates), before + 1)
        # The old intent files are untouched and still parse.
        for name, raw in legacy_bytes.items():
            self.assertEqual((self.state / name).read_bytes(), raw)
            json.loads(raw)
        # The next round sees a live attempt: no duplicate send. Restore the
        # running-agent facts first so the new attempt settles as live, not
        # cancelled-and-retried again.
        self.is_running_agent = True
        self.status = 'working'
        again = self.run_tick('--execute')
        self.assertNotEqual(again['result'].get('action'), 'launched')
        self.assertEqual(len(self.creates), before + 1)
        self.assertNotIn(self.store.attempt(result['attemptId'])['state'],
                         tick.ledger.TERMINAL_STATES)

    def test_retry_evidence_sweep_records_proofs_outside_candidate_path(self):
        # Issue #592: a failed task is excluded from planning while
        # allowAutoRetry is unset, so check_candidate's probe never runs for
        # it — the execute tick's bounded sweep must gather the proofs that
        # operator retry approval requires.
        key = self.failed_attempt_missing_evidence()
        self.assertEqual(self.store.retry_authorization(key)['reason'],
                         'process_not_terminated')
        self.is_running_agent = False
        self.fake.worktrees['worktrees'] = [
            {'id': 'repo-test::/old', 'isArchived': True}]
        self.parallel_terminals = {'repo-test::/old': {
            'worktreeId': 'repo-test::/old', 'handle': 'term-old'}}
        self.sweep_round()._probe_retry_evidence_sweep()
        verdict = self.store.retry_authorization(key)
        self.assertEqual((verdict['eligible'], verdict['reason']), (True, None))

    def test_retry_evidence_sweep_is_runtime_scoped_and_never_raises(self):
        key = self.failed_attempt_missing_evidence()
        # Another runtime's pending row is skipped even when its proofs are
        # observable; a broken store read must not break the round either.
        self.is_running_agent = False
        self.fake.worktrees['worktrees'] = [
            {'id': 'repo-test::/old', 'isArchived': True}]
        args = SimpleNamespace(state_dir=str(self.state), metadata='fake',
                               runtime_id='rt-other', status_timeout=30,
                               worktree_limit=200, execute=True)
        tick.Round(args, self.transport, lambda: self.at,
                   lambda: self.at / 1000, self.advance
                   )._probe_retry_evidence_sweep()
        self.assertEqual(self.store.retry_authorization(key)['reason'],
                         'process_not_terminated')
        args.runtime_id = 'rt'
        with patch.object(tick.scheduler.SchedulerStore, 'retry_evidence_pending',
                          side_effect=OSError('db gone')):
            tick.Round(args, self.transport, lambda: self.at,
                       lambda: self.at / 1000, self.advance
                       )._probe_retry_evidence_sweep()

    def test_task_delivery_sweep_shares_sync_pending_and_is_isolated(self):
        # Issue #623: the execute tick's post-round sweep runs the same
        # sync_pending the Center's manual refresh uses — here against a
        # ledger Failed task whose worktree HEAD already sits on main, so
        # the skipped-review manual merge is recorded, and a sweep crash
        # never fails the round.
        repo = self.root / 'repo'
        repo.mkdir()
        git(repo, 'init', '-b', 'main')
        git(repo, 'config', 'user.email', 'test@example.com')
        git(repo, 'config', 'user.name', 'Test')
        base = commit_file(repo, 'app.py', 'base\n', 'base')
        head = commit_file(repo, 'app.py', 'fixed\n', 'fix')
        archive = self.root / 'archive'
        archive.mkdir()
        lifecycle = tick.ops.lifecycle
        request = params('attempt-t1', 77)
        request['baseBranch'] = base
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(
            self.state, ref, lifecycle.task_record(request), {
                'origin': 'auto_refill', 'runtimeId': 'runtime-test',
                'recommendation': {'candidateId': 'pi:default',
                                   'agent': 'pi', 'profile': 'default',
                                   'modelId': 'model', 'poolId': 'pool'},
                'quotaOpening': None, 'retryAuthorized': False},
            archive_dir=str(archive))
        lifecycle.starting(self.state, ref)
        lifecycle.record_delivery(self.state, ref, {
            'verdict': 'development_started', 'evidence': {'reason': 'x'}})
        lifecycle.record_identity(self.state, ref, {
            'ok': True, 'result': {'status': 'verified', 'poolId': 'pool'}})
        lifecycle.record_worktree(self.state, ref, {'result': {'worktree': {
            'id': 'wt-t1', 'path': str(repo), 'head': head,
            'branch': 'main', 'createdWithAgent': 'pi'}}})
        evidence.record_change(self.state, ref, change(
            head='d' * 40, attempt='attempt-t1', worktree=str(repo)))
        lifecycle.transition(self.state, ref, 'Failed',
                             reason='verification_failed')

        rnd = self.sweep_round()
        rnd._sync_task_deliveries()
        sync = rnd.report.get('taskDeliverySync')
        self.assertIsNotNone(sync)
        self.assertEqual(sync['merged'][0]['taskKey'], ref['taskKey'])
        flow = taskflow.derive_task_flow(lifecycle.status(self.state, ref['taskKey']))
        self.assertEqual(flow['state'], 'merged')
        self.assertEqual(flow['review'], 'unknown')

        # A crashing sweep is isolated: the round survives and records nothing.
        with patch.object(tick.taskflow, 'sync_pending',
                          side_effect=OSError('ledger gone')):
            rnd2 = self.sweep_round()
            rnd2._sync_task_deliveries()
        self.assertNotIn('taskDeliverySync', rnd2.report)

    def test_delivery_queue_sweep_claims_and_gates(self):
        # Issue #698 AD3: the execute tick's post-round queue sweep claims a
        # pending delivery under the policy's maxConcurrent, and skips on
        # writer_busy, active stops, a dry round or a disabled policy.
        rnd = self.sweep_round()
        root = rnd.root
        (root / 'delivery-policy.json').write_text(json.dumps({
            'deliveryPolicy': {
                'schemaVersion': 1, 'revision': 1, 'enabled': True,
                'agent': 'pi', 'model': 'model',
                'target': {'repo': 'repo-test', 'remote': 'origin',
                           'branch': 'main'},
                'integration': 'pr',
                'allow': {'commit': True, 'pushSource': True,
                          'createPr': True},
                'maxConcurrent': 1, 'maxRetries': 2}}))
        # Watermark before the acceptance: the Accepted transition's own
        # listener enqueues a live pending request.
        delivery_queue.sync_pending(root, at=self.at - 1000)
        ref = delivered_attempt(root, issue=88, attempt='attempt-dq',
                                merged=None, at=self.at)
        self.assertEqual(
            delivery_queue.delivery_state(root, ref['taskKey'])['stage'],
            'pending')

        rnd._sync_delivery_queue()
        sync = rnd.report.get('deliveryQueueSync')
        self.assertIsNotNone(sync)
        self.assertEqual([row['taskKey'] for row in sync['claimed']],
                         [ref['taskKey']])
        # Issue #699 AD4: the claim hands off to the shared launch executor in
        # the same sweep. The fixture's worktree selector is not a real
        # `id:...::path`, so the pre-check blocks before any host mutation —
        # the launch attempt itself is the evidence the wiring ran.
        self.assertEqual(
            [row['taskKey'] for row in sync['launches']],
            [ref['taskKey']])
        self.assertEqual(sync['launches'][0]['blocked'],
                         'delivery_worktree_selector_invalid')
        self.assertEqual(
            delivery_queue.delivery_state(root, ref['taskKey'])['stage'],
            'blocked')

        # writer_busy and active stops both gate the write-intent sweep off.
        for gate in ({'result': {'reason': 'writer_busy'}},
                     {'stops': [{'reason': 'x'}]}):
            other = self.sweep_round()
            other.report.update(gate)
            other._sync_delivery_queue()
            self.assertNotIn('deliveryQueueSync', other.report)
        dry = self.observe_round()
        dry._sync_delivery_queue()
        self.assertNotIn('deliveryQueueSync', dry.report)

        # A state dir with no enabled policy is a pure read: no watermark,
        # no queue directory, nothing claimed.
        empty = self.root / 'empty-state'
        empty.mkdir(mode=0o700)
        args = SimpleNamespace(state_dir=str(empty), metadata='fake',
                               runtime_id='rt', status_timeout=30,
                               worktree_limit=200, execute=True)
        quiet = tick.Round(args, self.transport, lambda: self.at,
                           lambda: self.at / 1000, self.advance)
        quiet._sync_delivery_queue()
        self.assertNotIn('deliveryQueueSync', quiet.report)
        self.assertFalse((empty / 'delivery-queue').exists())

    def test_delivery_queue_sweep_stop_scopes(self):
        # Issue #761: unrelated pool/path/other-repo stops never block
        # _sync_delivery_queue; global/user stops and matching repo stops
        # still block new delivery launches and merge-train staging.
        def setup_policy(root):
            (root / 'delivery-policy.json').write_text(json.dumps({
                'deliveryPolicy': {
                    'schemaVersion': 1, 'revision': 1, 'enabled': True,
                    'agent': 'pi', 'model': 'model',
                    'target': {'repo': 'repo-test', 'remote': 'origin',
                               'branch': 'main'},
                    'integration': 'pr',
                    'allow': {'commit': True, 'pushSource': True,
                              'createPr': True},
                    'maxConcurrent': 2, 'maxRetries': 2}}))

        # 1. Global / user / matching repo stops block new launches and
        #    merge-train staging for a pending request.
        rnd = self.sweep_round()
        root = rnd.root
        setup_policy(root)
        delivery_queue.sync_pending(root, at=self.at - 1000)
        ref = delivered_attempt(root, issue=761, attempt='attempt-761',
                                merged=None, at=self.at)
        self.assertEqual(
            delivery_queue.delivery_state(root, ref['taskKey'])['stage'],
            'pending')

        for stop in (
            {'scope': 'global', 'target': '', 'code': 'authorization_expired'},
            {'scope': 'user', 'target': 'operator', 'code': 'user_pause'},
            {'scope': 'repo', 'target': 'id:repo-test', 'code': 'user_pause'},
            {'scope': 'repo', 'target': 'repo-test', 'code': 'user_pause'},
            {'scope': 'path', 'target': ref['taskKey'], 'code': 'path_frozen'},
        ):
            blocked = self.sweep_round()
            blocked.report['stops'] = [stop]
            with patch.object(tick.merge_train_sync, 'sync',
                              return_value={'enabled': False}) as mt_sync:
                blocked._sync_delivery_queue()
            self.assertNotIn('deliveryQueueSync', blocked.report, stop)
            self.assertEqual(
                delivery_queue.delivery_state(root, ref['taskKey'])['stage'],
                'pending', stop)
            if stop['scope'] != 'path':
                mt_sync.assert_not_called()

        # 2. Unrelated pool, path, and other-repo stops allow the sweep to
        #    proceed and claim/launch the pending delivery.
        for stop in (
            {'scope': 'pool', 'target': 'pool-other',
             'code': 'admission_unverified'},
            {'scope': 'path', 'target': 'task-other', 'code': 'path_frozen'},
            {'scope': 'repo', 'target': 'id:other-repo', 'code': 'user_pause'},
        ):
            issue_num = 762 + ['pool', 'path', 'repo'].index(stop['scope'])
            ref_i = delivered_attempt(
                root, issue=issue_num, attempt='attempt-%d' % issue_num,
                merged=None, at=self.at + issue_num)
            allowed = self.sweep_round()
            allowed.report['stops'] = [stop]
            allowed._sync_delivery_queue()
            sync = allowed.report.get('deliveryQueueSync')
            self.assertIsNotNone(sync, stop)
            self.assertIn(ref_i['taskKey'],
                          [row['taskKey'] for row in sync['claimed']], stop)
            self.assertIn(ref_i['taskKey'],
                          [row['taskKey'] for row in sync['launches']], stop)

    def test_delivery_queue_sweep_converges_merged_expired_launching_under_stops(self):
        # Issue #761 regression: taskFlow is already merged while deliveryQueue
        # is stuck in expired `launching` (phase: sent). One tick under an
        # unrelated pool stop — and even under a matching repo stop — resolves
        # the queue entry to `merged` and runs postMerge closeout, while a
        # sibling pending task is not launched under the repo stop.
        rnd = self.sweep_round()
        root = rnd.root
        (root / 'delivery-policy.json').write_text(json.dumps({
            'deliveryPolicy': {
                'schemaVersion': 1, 'revision': 1, 'enabled': True,
                'agent': 'pi', 'model': 'model',
                'target': {'repo': 'repo-test', 'remote': 'origin',
                           'branch': 'main'},
                'integration': 'pr',
                'allow': {'commit': True, 'pushSource': True,
                          'createPr': True},
                'maxConcurrent': 2, 'maxRetries': 2}}))
        delivery_queue.sync_pending(root, at=self.at - 10000)

        def make_expired_launching_merged(issue_num, attempt_id):
            ref = delivered_attempt(root, issue=issue_num, attempt=attempt_id,
                                    merged=None, at=self.at - 5000)
            claim = delivery_queue.claim_delivery(
                root, ref['taskKey'], holder='tick:old',
                lease_ms=1000, at=self.at - 4000)
            delivery_queue.advance_delivery(
                root, ref['taskKey'], generation=claim['generation'],
                op_key=claim['opKey'], stage='launching',
                detail={'launch': {'phase': 'sent', 'opKey': claim['opKey'],
                                   'generation': claim['generation']}},
                at=self.at - 3500)
            state = delivery_queue.delivery_state(root, ref['taskKey'])
            self.assertEqual(state['stage'], 'launching')
            self.assertLess(state['lease']['expiresAt'], self.at)
            tick.ledger.record_task_record(root, ref['taskKey'], {
                'recordType': 'delivery', 'merged': True,
                'headSha': state['request']['reviewedHead'],
                'commit': 'e' * 40, 'sourceAttemptId': attempt_id})
            return ref

        # Case A: unrelated pool stop (e.g. admission_unverified / pool_held).
        ref_pool = make_expired_launching_merged(753, 'attempt-753')
        rnd_pool = self.sweep_round()
        rnd_pool.report['stops'] = [
            {'scope': 'pool', 'target': 'pool-unrelated',
             'code': 'admission_unverified'},
        ]
        rnd_pool._sync_delivery_queue()
        sync_pool = rnd_pool.report.get('deliveryQueueSync')
        self.assertIsNotNone(sync_pool)
        self.assertIn(ref_pool['taskKey'], sync_pool['resolved'])
        self.assertEqual([row['taskKey'] for row in sync_pool['claimed']],
                         [ref_pool['taskKey']])
        self.assertTrue(sync_pool['claimed'][0]['postMerge'])
        self.assertEqual([row['taskKey'] for row in sync_pool['closeouts']],
                         [ref_pool['taskKey']])
        self.assertNotIn('launches', sync_pool)
        self.assertNotEqual(
            delivery_queue.delivery_state(root, ref_pool['taskKey'])['stage'],
            'launching')

        # Case B: matching repo stop blocks a sibling pending task's launch
        # while still resolving and settling an already-merged expired launch.
        ref_repo = make_expired_launching_merged(754, 'attempt-754')
        ref_pending = delivered_attempt(root, issue=755, attempt='attempt-755',
                                        merged=None, at=self.at - 1000)
        rnd_repo = self.sweep_round()
        rnd_repo.report['stops'] = [
            {'scope': 'repo', 'target': 'id:repo-test', 'code': 'user_pause'},
        ]
        rnd_repo._sync_delivery_queue()
        sync_repo = rnd_repo.report.get('deliveryQueueSync')
        self.assertIsNotNone(sync_repo)
        self.assertIn(ref_repo['taskKey'], sync_repo['resolved'])
        self.assertEqual([row['taskKey'] for row in sync_repo['claimed']],
                         [ref_repo['taskKey']])
        self.assertTrue(sync_repo['claimed'][0]['postMerge'])
        self.assertEqual([row['taskKey'] for row in sync_repo['closeouts']],
                         [ref_repo['taskKey']])
        self.assertNotIn('launches', sync_repo)
        self.assertEqual(
            delivery_queue.delivery_state(root, ref_pending['taskKey'])['stage'],
            'pending')


class CollectShortCircuitTests(TickCase):
    """Issue #821: deterministic no-launch rounds skip collect_snapshot."""

    def assert_short_circuit(self, report, reason):
        result = report['result']
        self.assertEqual((result['action'], result['reason']), ('no_launch', reason))
        self.assertIn('reconciliation', report)
        methods = [method for method, _params in self.fake.calls]
        self.assertNotIn('github.listWorkItems', methods)
        self.assertNotIn('agent.quota.recommend', methods)

    def test_start_limit_reached_skips_remote_snapshot(self):
        self.authorize(starts=1)
        launched = self.run_tick('--execute')
        self.assertEqual(launched['result']['action'], 'launched')
        self.fake.calls.clear()
        with patch.object(tick.plan, 'collect_snapshot',
                          wraps=tick.plan.collect_snapshot) as collect:
            report = self.run_tick('--execute')
        collect.assert_not_called()
        self.assert_short_circuit(report, 'start_limit_reached')

    def test_concurrency_full_skips_remote_snapshot(self):
        self.authorize(starts=2)
        launched = self.run_tick('--execute')
        self.assertEqual(launched['result']['action'], 'launched')
        self.fake.calls.clear()
        with patch.object(tick.plan, 'collect_snapshot',
                          wraps=tick.plan.collect_snapshot) as collect:
            report = self.run_tick('--execute')
        collect.assert_not_called()
        self.assert_short_circuit(report, 'concurrency_full')
        concurrency = report['result']['plan']['concurrency']
        self.assertEqual((concurrency['maxActive'], concurrency['currentActive'],
                          concurrency['available']), (1, 1, 0))

    def test_reconcile_release_skips_remote_snapshot(self):
        wt, base = self.make_repo()
        self.config['baseBranch'] = base
        self.wt_path = wt
        self.authorize_wide(starts=2)
        self.identity = {'status': 'pending'}
        self.run_tick('--execute')
        params = self.creates[0][0]
        head = self.write_change(wt)
        self.write_verification(self.archive_dir(params), wt, head, exit_code=1)
        self.run_tick('--execute')
        self.at += 16 * 60 * 1000
        self.refresh_quota()
        self.run_tick('--execute')
        self.check_state('Blocked')
        self.status = 'idle'
        self.identity = {'status': 'verified', 'poolId': 'pool'}
        self.unblock_issue2()
        self.fake.calls.clear()
        with patch.object(tick.plan, 'collect_snapshot',
                          wraps=tick.plan.collect_snapshot) as collect:
            report = self.run_tick('--execute')
        collect.assert_not_called()
        self.assert_short_circuit(report, 'active_claim_held')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('Failed', 'Failed'))
        again = self.run_tick('--execute')
        self.assertEqual(again['result']['action'], 'launched')
        self.assertEqual(self.creates[1][0]['linkedIssue'], 2)

    def test_short_circuit_respects_active_stop(self):
        self.authorize(starts=2)
        launched = self.run_tick('--execute')
        self.assertEqual(launched['result']['action'], 'launched')
        self.store.pause(scope='global', code='user_pause', reason='operator')
        self.fake.calls.clear()
        with patch.object(tick.plan, 'collect_snapshot',
                          wraps=tick.plan.collect_snapshot) as collect:
            report = self.run_tick('--execute')
        collect.assert_not_called()
        result = report['result']
        self.assertEqual((result['action'], result['reason']),
                         ('paused', 'user_pause'))
        self.assertNotIn('github.listWorkItems',
                         [method for method, _params in self.fake.calls])

    def test_dry_run_never_short_circuits(self):
        self.authorize(starts=1)
        launched = self.run_tick('--execute')
        self.assertEqual(launched['result']['action'], 'launched')
        self.fake.calls.clear()
        with patch.object(tick.plan, 'collect_snapshot',
                          wraps=tick.plan.collect_snapshot) as collect:
            report = self.run_tick()
        self.assertEqual(collect.call_count, 1)
        self.assertIn('snapshotPath', report)
        self.assertIn('github.listWorkItems',
                      [method for method, _params in self.fake.calls])
