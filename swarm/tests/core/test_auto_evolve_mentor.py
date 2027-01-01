"""Mentored pair launch, checkpoint gate, wait/timeout and mentor recycle."""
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
import auto_evolve_evidence as evidence
import auto_evolve_mentor as mentor
import auto_evolve_taskflow as taskflow
import auto_evolve_tick as tick
from auto_evolve_fixture import LifecycleCase, change, params, window
from auto_evolve_plan_fixture import NOW, issue, quota
from core.test_auto_evolve_plan import FakeTransport
from auto_evolve_scheduler_fixture import queue
from core.test_auto_evolve_taskflow import commit_file, git
from auto_evolve_tick_fixture import MentoredTickCase, TickCase


class MentoredTickTests(MentoredTickCase):

    def test_mentored_launch_pairs_terminals_and_delivers_contracts(self):
        result, params = self.mentored_launch()
        # The create carried only the bootstrap; real prompts went via send.
        self.assertEqual(params['startupPrompt'], tick.MENTORED_BOOTSTRAP_PROMPT)
        self.assertNotIn('verification.json', params['startupPrompt'])
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'send', 'send'])
        run_params = self.pair_calls[0][1]
        self.assertEqual(run_params['objective'],
                         'Mentored pair: ' + params['name'])
        self.assertEqual(run_params['from'], 'term')
        create_params = self.pair_calls[1][1]
        self.assertEqual(create_params['worktree'], 'id:repo-test::/test')
        self.assertEqual(create_params['startupAgent'], 'codex')
        self.assertEqual(create_params['autoEvolveCandidate'], {
            'candidateId': 'b', 'agent': 'codex', 'profile': 'default',
            'modelId': 'model2', 'poolId': 'pool2'})
        self.assertTrue(create_params['orchestrate'])
        # Issue #587: silent-visible tab create — never the focus-skipping
        # `presentation: 'background'` that split the pane identity on reattach.
        self.assertIs(create_params['surfaceOwner'], False)
        self.assertNotIn('presentation', create_params)
        self.assertEqual(create_params['clientMutationId'],
                         result['attemptId'] + '-mentor')
        # Issue #586: the Mentor prompt waits on the host's own tui-idle
        # readiness verdict, not an agentStatus poll.
        wait_params = self.pair_calls[2][1]
        self.assertEqual(wait_params['terminal'], self.MENTOR)
        self.assertEqual(wait_params['for'], 'tui-idle')
        self.assertTrue(0 < wait_params['timeoutMs'] <= 60_000)
        mentor_send, worker_send = (p for _, p in self.pair_calls[3:5])
        self.assertEqual(mentor_send['terminal'], self.MENTOR)
        self.assertIn(self.RUN, mentor_send['text'])
        self.assertIn('term', mentor_send['text'])
        self.assertIn(tick.MENTOR_MODE_SKILL_PATH, mentor_send['text'])
        self.assertEqual(worker_send['terminal'], 'term')
        self.assertIn(self.RUN, worker_send['text'])
        self.assertIn(self.MENTOR, worker_send['text'])
        self.assertIn('verification.json', worker_send['text'])
        self.assertIn(tick.MENTOR_MODE_CHECKPOINT_PATH, worker_send['text'])
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'active')
        self.assertEqual((mentor['runId'], mentor['mentorHandle'],
                          mentor['workerHandle']), (self.RUN, self.MENTOR, 'term'))
        self.assertEqual(mentor['mentorAgent'], 'codex')
        self.assertEqual(mentor['mentorPoolId'], 'pool2')
        self.assertEqual(mentor['mentorCandidateId'], 'b')
        self.assertEqual(mentor['mentorProfile'], 'default')
        self.assertEqual(mentor['mentorModelId'], 'model2')

    def test_mentored_launch_records_ledger_and_center_launch_metadata(self):
        result, _ = self.mentored_launch()
        entry = self.entry()
        attempt = entry['ledger']
        self.assertEqual(attempt['launchMode'], 'mentored')
        self.assertEqual(attempt['workerPool'], 'pool')
        self.assertEqual(attempt['mentorPool'], 'pool2')
        self.assertEqual(attempt['mentorCandidateId'], 'b')
        self.assertEqual(attempt['mentorProfile'], 'default')
        self.assertEqual(attempt['mentorModelId'], 'model2')
        self.assertIs(attempt['degradedToSingle'], False)
        self.assertIsNone(attempt['degradationReason'])
        view = center.execute([self.state], {'action': 'snapshot'}, now=lambda: self.at)
        item = view['items'][0]
        self.assertEqual(item['launchMode'], 'mentored')
        self.assertEqual(item['workerPool'], 'pool')
        self.assertEqual(item['mentorPool'], 'pool2')
        self.assertIs(item['degradedToSingle'], False)
        self.assertIsNone(item['degradationReason'])
        report = tick.ops.morning_report(self.state, at=self.at)
        self.assertIn('launchMode=mentored', report)
        self.assertIn('workerPool=`pool`', report)
        self.assertIn('mentorPool=`pool2`', report)

    def test_mentored_heavy_worker_admission_steps_down_one_tier(self):
        # Issue #561: the Worker quota read runs at standard while the Mentor
        # and the recorded dispatch tier stay heavy.
        labeled = dict(issue(1, labels=['agent-ready', 'task-tier:heavy']),
                       type='issue')
        self.fake.issues[0] = labeled
        self.fake.pr_states[1] = labeled
        self.auth['mentored'] = {'tiers': ['heavy']}
        pool2 = self.fake.quota['poolSnapshots']['pool2']
        pool2.update(observedAt=NOW,
                     primaryWindow=window(20, 300, NOW + 3_600_000, NOW),
                     secondaryWindow=window(60, 10080, NOW + 86_400_000, NOW))
        self.config['allowedAgents'] = ['pi', 'codex']
        worker = {key: self.fake.quota['rankedCandidates'][0][key]
                  for key in tick.rpc.CANDIDATE_FIELDS}
        self.fake.quota['autoEvolveCandidate'] = dict(worker)
        self.identity.update(worker)
        standard = copy.deepcopy(self.fake.quota)
        standard['taskTier'] = 'standard'
        heavy = copy.deepcopy(self.fake.quota)
        heavy['taskTier'] = 'heavy'
        heavy['rankedCandidates'] = [dict(heavy['rankedCandidates'][1])]
        heavy['selectedCandidateId'] = 'b'
        seen = []

        def router(params):
            seen.append(params.get('taskTier'))
            return heavy if params.get('taskTier') == 'heavy' else standard

        self.fake.quota_router = router
        self.authorize(starts=1, launch_mode='mentored')
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        attempt = self.entry()['ledger']
        self.assertEqual(attempt['launchMode'], 'mentored')
        self.assertEqual(attempt['taskTier']['tier'], 'heavy')
        self.assertEqual(attempt['admissionTaskTier']['tier'], 'standard')
        self.assertEqual(attempt['workerPool'], 'pool')
        self.assertEqual(attempt['mentorPool'], 'pool2')
        # collect: untiered + heavy dispatch + standard worker; prepare: standard.
        self.assertEqual(seen, [None, 'heavy', 'standard', 'standard'])
        mentor, _ = self.mentor_receipt(report['result']['attemptId'])
        self.assertEqual(mentor['status'], 'active')
        self.assertEqual(mentor['mentorCandidateId'], 'b')

    def test_mentored_worker_candidate_binds_non_top_candidate(self):
        # Issue #561: the plan's Worker need not be the host's top-1. The
        # standard ranking puts the Mentor candidate first; the Worker is a
        # different model on a different pool of the same agent, and a full
        # execute must still launch Worker=devin:swe-2-flash paired with
        # Mentor=devin:gemini-4-neon.
        neon = {'candidateId': 'devin-neon', 'agent': 'devin',
                'profile': 'default', 'modelId': 'gemini-4-neon',
                'poolId': 'devin_code_plan', 'eligible': True,
                'skipReasons': [], 'summary': 'mentor'}
        flash = {'candidateId': 'devin-flash', 'agent': 'devin',
                 'profile': 'default', 'modelId': 'swe-2-flash',
                 'poolId': 'devin_free_models', 'eligible': True,
                 'skipReasons': [], 'summary': 'worker'}

        def devin_pool(pool_id):
            return {'poolId': pool_id, 'observedAt': NOW, 'source': 'live_quota',
                    'isStale': False, 'activeInFlight': 0,
                    'admission': {'status': 'admitted'},
                    'primaryWindow': window(20, 300, NOW + 3_600_000, NOW),
                    'secondaryWindow': window(60, 10080, NOW + 86_400_000, NOW)}

        decision = quota(selected='devin-neon', taskTier='standard',
                         rankedCandidates=[neon, flash],
                         poolSnapshots={'devin_code_plan': devin_pool('devin_code_plan'),
                                        'devin_free_models': devin_pool('devin_free_models')})
        self.fake.quota = decision
        self.auth['mentored'] = {'tiers': ['standard'],
                                 'workerCandidates': ['devin:swe-2-flash'],
                                 'mentorCandidates': ['devin:gemini-4-neon']}
        self.config['allowedAgents'] = ['pi', 'devin']

        def router(params):
            result = copy.deepcopy(decision)
            candidate = params.get('autoEvolveCandidate')
            if candidate is not None:
                result['autoEvolveCandidate'] = dict(candidate)
                result['selectedCandidateId'] = candidate['candidateId']
            return result

        self.fake.quota_router = router
        self.authorize(starts=1, launch_mode='mentored')
        flash_fields = {key: flash[key] for key in tick.rpc.CANDIDATE_FIELDS}
        neon_fields = {key: neon[key] for key in tick.rpc.CANDIDATE_FIELDS}
        self.identity.clear()
        self.identity.update({'status': 'verified',
                              'poolId': 'devin_free_models', **flash_fields})
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        attempt = self.entry()['ledger']
        self.assertEqual(attempt['launchMode'], 'mentored')
        self.assertEqual(attempt['workerPool'], 'devin_free_models')
        self.assertEqual(attempt['mentorPool'], 'devin_code_plan')
        self.assertEqual(attempt['mentorCandidateId'], 'devin-neon')
        self.assertEqual(attempt['mentorModelId'], 'gemini-4-neon')
        params, _ = self.creates[0]
        self.assertEqual(params['startupAgent'], 'devin')
        self.assertEqual(params['autoEvolveCandidate'], flash_fields)
        creates = {kind: payload for kind, payload in self.pair_calls}
        self.assertEqual(creates['mentorCreate']['startupAgent'], 'devin')
        self.assertEqual(creates['mentorCreate']['autoEvolveCandidate'], neon_fields)
        # The admission recommend carried the bound worker candidate.
        bound = [payload for method, payload in self.fake.calls
                 if method == 'agent.quota.recommend'
                 and payload.get('autoEvolveCandidate') == flash_fields]
        self.assertTrue(bound)

    def test_run_create_failure_degrades_to_single_without_orphans(self):
        self.run_create_ok = False
        result, _ = self.mentored_launch()
        self.assertEqual(self.kinds(), ['runCreate', 'send'])
        send = self.pair_calls[1][1]
        self.assertEqual(send['terminal'], 'term')
        self.assertIn('single writer', send['text'])
        self.assertIn('verification.json', send['text'])
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'], 'run_create_refused:run_refused')
        self.assertEqual(mentor['workerPrompt'], 'degraded_single')
        self.assertIsNone(mentor['runId'])
        self.assertIsNone(mentor['mentorHandle'])
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_degraded_mentor_launch_records_reason_in_ledger_center_and_report(self):
        self.run_create_ok = False
        result, _ = self.mentored_launch()
        entry = self.entry()
        attempt = entry['ledger']
        self.assertEqual(attempt['launchMode'], 'mentored')
        self.assertEqual(attempt['workerPool'], 'pool')
        self.assertEqual(attempt['mentorPool'], 'pool2')
        self.assertIs(attempt['degradedToSingle'], True)
        self.assertEqual(attempt['degradationReason'],
                         'run_create_refused:run_refused')
        view = center.execute([self.state], {'action': 'snapshot'}, now=lambda: self.at)
        item = view['items'][0]
        self.assertEqual(item['launchMode'], 'mentored')
        self.assertIs(item['degradedToSingle'], True)
        self.assertEqual(item['degradationReason'], 'run_create_refused:run_refused')
        self.assertEqual(item['mentorPool'], 'pool2')
        report = tick.ops.morning_report(self.state, at=self.at)
        self.assertIn('degradedToSingle=true', report)
        self.assertIn('run_create_refused', report)

    def test_run_create_contract_refusal_keeps_its_code_in_evidence(self):
        self.run_create_ok = False
        self.run_create_error = {
            'code': 'orchestration_migration_required',
            'message': 'This orchestration mutation uses an obsolete contract.',
            'data': {'reason': 'client_contract_missing', 'requiredContractVersion': 1}}
        result, _ = self.mentored_launch()
        expected = ('run_create_refused:orchestration_migration_required:'
                    'client_contract_missing')
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['reason'], expected)
        self.assertEqual(self.entry()['ledger']['degradationReason'], expected)
        report = tick.ops.morning_report(self.state, at=self.at)
        self.assertIn('client_contract_missing', report)

    def test_mentor_terminal_failure_cleans_run_and_degrades(self):
        self.mentor_create_ok = False
        result, _ = self.mentored_launch()
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'unbind', 'send'])
        self.assertEqual(self.pair_calls[2][1], {'run': self.RUN, 'from': 'term'})
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'], 'mentor_terminal_refused:create_refused')
        self.assertTrue(mentor['runUnbound'])
        self.assertIsNone(mentor['mentorHandle'])
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_mentor_prompt_failure_closes_pair_and_degrades(self):
        self.mentor_send_ok = False
        result, _ = self.mentored_launch()
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'send',
                          'close', 'unbind', 'send'])
        self.assertEqual(self.pair_calls[4][1], {'terminal': self.MENTOR})
        self.assertLess(self.kinds().index('close'), self.kinds().index('unbind'))
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertTrue(mentor['mentorClosed'])
        self.assertTrue(mentor['runUnbound'])
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_worker_prompt_failure_is_unconfirmed_and_cleans_pair(self):
        self.worker_send_ok = False
        self.enable_mentored()
        self.authorize(launch_mode='mentored')
        self.run_tick('--execute')
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'send', 'send',
                          'close', 'unbind', 'send'])
        self.assertLess(self.kinds().index('close'), self.kinds().index('unbind'))
        self.assertEqual(self.entry()['schedulerState'], 'Unconfirmed')

    def test_ready_for_review_preserves_live_mentor_until_delivery_or_terminal_state(self):
        aid, _, head = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2,
                                                  summary='ship it'))
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertFalse(self.pair_calls)
        self.assertNotIn('mentorRecycle', self.store.attempt(aid)['worktree'])
        # A later round in ReadyForReview keeps the Mentor TUI and pair Run live.
        self.run_tick('--execute')
        self.assertFalse(self.pair_calls)
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        # Accepting the review still keeps the Mentor live until delivery is proven (#628).
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.assertEqual(self.entry()['schedulerState'], 'Accepted')
        self.run_tick('--execute')
        self.assertFalse(self.pair_calls)
        self.assertNotIn('mentorRecycle', self.store.attempt(aid)['worktree'])
        # Once delivery is proven in the ledger, the Mentor recycles cleanly.
        ref = {'taskKey': self.entry()['taskKey'], 'attemptId': aid}
        evidence.record_merge(self.state, ref, {'merged': True, 'commit': head},
                              at=self.at)
        self.run_tick('--execute')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        self.assertEqual(self.pair_calls[-2][1], {'terminal': self.MENTOR})
        self.assertEqual(self.pair_calls[-1][1], {'run': self.RUN, 'from': 'term'})
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])
        # A later round finds nothing left to recycle: no pair RPCs at all.
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertFalse(self.pair_calls)
        self.assertEqual(self.entry()['schedulerState'], 'Accepted')

    def test_recycle_close_failure_stays_pending_without_unbind(self):
        aid, _, head = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        tick.ops.record_review(self.state, aid, verdict='rejected',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.assertEqual(self.entry()['schedulerState'], 'Rejected')
        self.close_ok = False
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertNotIn('unbind', self.kinds())
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertFalse(recycle['closed'])
        self.assertFalse(recycle['unbound'])
        # Next round retries only the recycle — no observe, no settle.
        self.close_ok = True
        self.calls.clear()
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertEqual(self.kinds(), ['close', 'unbind'])
        self.assertNotIn('terminal.agentStatus', self.calls)
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    def test_fast_bootstrap_ack_idle_still_pairs_and_confirms_formal_turn(self):
        # Issue #576: a fast Worker answers the bootstrap prompt and is already
        # idle on the first status read; delivery must be confirmed on the real
        # Worker prompt, not the bootstrap placeholder.
        self.startup_followup = {'deliveryId': 'd-bootstrap', 'handle': 'term',
                                 'outcome': 'input_accepted', 'turnObserved': False}
        self.bootstrap_idle = True
        self.status = 'working'
        result, _ = self.mentored_launch()
        self.assertEqual(result['state'], 'Running')
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'send', 'send'])
        # #706: an active pair is confirmed on the formal prompt's own
        # durable receipt, so the pane-level turn poll never runs.
        self.assertEqual(self.worker_trace, ['idle', 'formal-send'])
        self.assertIn('terminal.startupFollowup', self.calls)
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'active')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Running')
        self.assertEqual(entry['ledger']['delivery']['verdict'], 'development_started')

    def test_degraded_pair_confirms_formal_turn_after_fast_bootstrap(self):
        # Issue #576: pair failure sends the single-writer prompt; the degraded
        # Worker is then confirmed on that formal prompt, not on the bootstrap.
        self.run_create_ok = False
        self.startup_followup = {'deliveryId': 'd-bootstrap', 'handle': 'term',
                                 'outcome': 'input_accepted', 'turnObserved': False}
        self.bootstrap_idle = True
        self.status = 'working'
        result, _ = self.mentored_launch()
        self.assertEqual(result['state'], 'Running')
        self.assertEqual(self.kinds(), ['runCreate', 'send'])
        self.assertEqual(self.worker_trace, ['idle', 'formal-send', 'working'])
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['workerPrompt'], 'degraded_single')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Running')
        self.assertEqual(entry['ledger']['delivery']['verdict'], 'development_started')

    def test_formal_prompt_without_turn_is_launch_unconfirmed_and_keeps_mentor_receipt(self):
        # Issue #576/#706: when the active pair's formal Worker prompt never
        # reaches turn_started, the delivery verdict is launch_unconfirmed but
        # the accepted prompt and pair are proven — the attempt lands Running
        # (holding its slot) and the per-tick watch owns the pending turn.
        self.startup_followup = {'deliveryId': 'd-bootstrap', 'handle': 'term',
                                 'outcome': 'input_accepted', 'turnObserved': False}
        self.bootstrap_idle = True
        self.status = 'idle'
        # Only the Worker's formal prompt lacks turn_started; the Mentor's
        # own prompt still proves its turn so the pair stays active.
        self.send_prompt_stages = {'*': ['input_accepted', 'turn_started'],
                                   'term': ['input_accepted']}
        self.enable_mentored()
        self.authorize(launch_mode='mentored')
        self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Running')
        self.assertEqual(entry['ledgerState'], 'Running')
        attempt = entry['ledger']
        ref = tick.ledger.attempt_ref(self.creates[0][0])
        evidence = tick.ledger.read_attempt_evidence(self.state, ref, 'delivery')
        self.assertEqual(evidence['reason'], 'formal_turn_unconfirmed')
        worktree = self.store.attempt(attempt['attemptId'])['worktree']
        self.assertEqual(worktree['mentor']['status'], 'active')
        self.assertEqual(worktree['mentor']['workerTask']['status'], 'pending')
        self.assertEqual((worktree['mentor']['runId'], worktree['mentor']['mentorHandle']),
                         (self.RUN, self.MENTOR))
        # The last send is the launch-time observation replay of the durable
        # formal-prompt mutation — observation only, never a resend (#706).
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'send', 'send',
                          'send'])

    def test_bootstrap_dead_worker_is_launch_unconfirmed_without_pair(self):
        # Issue #576: a Worker process that never comes up keeps the original
        # launch_unconfirmed contract and never creates a Run or Mentor.
        self.is_running_agent = False
        self.status = 'idle'
        self.enable_mentored()
        self.authorize(launch_mode='mentored')
        self.run_tick('--execute')
        entry = self.entry()
        self.assertEqual(entry['schedulerState'], 'Unconfirmed')
        self.assertEqual(entry['ledger']['failure']['code'], 'launch_unconfirmed')
        ref = tick.ledger.attempt_ref(self.creates[0][0])
        evidence = tick.ledger.read_attempt_evidence(self.state, ref, 'delivery')
        self.assertEqual(evidence['reason'], 'agent-not-running')
        self.assertEqual(self.pair_calls, [])

    def test_degraded_pair_settles_without_recycle_calls(self):
        self.run_create_ok = False
        aid, _, _ = self.mentored_settle()
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertFalse(self.pair_calls)
        recycle = (self.store.attempt(aid)['worktree'].get('mentorRecycle') or {})
        self.assertNotEqual(recycle.get('closed'), False)
        self.assertNotEqual(recycle.get('unbound'), False)

    def test_mentor_escalate_idle_holds_and_escalates_to_needs_decision(self):
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message(
            'escalate', 'milestone', seq=3,
            summary='review rounds exhausted; authorize a follow-up cycle?'))
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        self.assert_inbox_read()
        facts, = report['reconciliation']
        self.assertEqual(facts['mentor']['verdict'], 'escalate')
        self.assertEqual(facts['mentorGate'], 'mentor_escalate')
        self.assertIsNone(facts.get('completion'))
        self.assertEqual(facts['mentorDecision']['state'], 'NeedsDecision')
        entry = self.entry()
        self.assertEqual((entry['schedulerState'], entry['ledgerState']),
                         ('NeedsDecision', 'NeedsDecision'))
        detail = entry['ledger']['transitions'][-1]['detail']
        self.assertEqual(detail['options'], ['continue'])
        card = detail['card']
        self.assertEqual(card['type'], 'mentor_escalate')
        self.assertEqual(card['context']['mentorMessageKey'], 'id:msg-3')
        self.assertEqual(card['context']['checkpoint'], 'milestone')
        self.assertEqual(card['context']['mentorRunId'], self.RUN)
        self.assertNotIn('close', self.kinds())
        self.assertNotIn('unbind', self.kinds())
        mentor, _ = self.mentor_receipt(aid)
        self.assertEqual(mentor['status'], 'active')

    def pending_escalation(self):
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('escalate', 'milestone', seq=3))
        self.run_tick('--execute')
        self.check_state('NeedsDecision')
        return aid

    def center_call(self, action='snapshot', runtime='rt', **request):
        return center.execute([self.state], dict(request, action=action),
                              now=lambda: self.at, runtime_id=runtime)

    def resume_escalation(self, *, rebound, paused):
        aid = self.pending_escalation()
        runtime = 'rt2' if rebound else 'rt'
        if rebound:
            self.rebind(runtime)
        before, = self.center_call(runtime=runtime)['items']
        if paused:
            self.store.pause(scope='pool', target='other', code='admission_unverified',
                             reason='unrelated', at=self.at)
        view = self.center_call(runtime=runtime)
        item, = view['items']
        self.assertTrue(item['authorizationOk'], item.get('decisionBlockers'))
        self.assertEqual(view['runs'][0]['policyBlocked'], paused)
        self.assertEqual(item['id'], before['id'])
        result = self.center_call('decide', runtime, ids=[item['id']], scope='once',
                                  choice='continue', confirmed=True)
        self.assertEqual(result['decisionResult']['applied'], [item['id']])
        self.assertEqual(self.check_state('Running')['scheduler']['attemptId'], aid)
        facts, = self.run_tick('--execute', runtime=runtime)['reconciliation']
        if rebound:
            self.assertEqual(facts['recovery']['verdict'], 'adopted')
        self.assertEqual(facts['mentorGate'], 'mentor_escalate_resolved')
        entry = self.check_state('Running')
        self.assertEqual(entry['ledger']['runtimeId'], 'rt')
        self.assertEqual(entry['scheduler']['request']['runtimeId'], 'rt')
        self.assertEqual(len(self.store.attempts()), 1)
        if rebound and not paused:
            self.set_mentor_inbox(self.mentor_message('escalate', 'pre-delivery', seq=4))
            self.run_tick('--execute', runtime=runtime)
            self.check_state('NeedsDecision')

    def test_mentor_resume_rebound(self):
        self.resume_escalation(rebound=True, paused=False)

    def test_mentor_resume_unrelated_pool(self):
        self.resume_escalation(rebound=False, paused=True)

    def test_mentor_resume_rebound_and_unrelated_pool(self):
        self.resume_escalation(rebound=True, paused=True)

    def test_mentor_resume_rechecks_blockers(self):
        self.pending_escalation()
        self.rebind()
        item, = self.center_call(runtime='rt2')['items']
        args = dict(ids=[item['id']], scope='once', choice='continue', confirmed=True)

        def blocked(runtime='rt2'):
            current, = self.center_call(runtime=runtime)['items']
            self.assertFalse(current['authorizationOk'])
            self.assertTrue(current['decisionBlockers'])
            with self.assertRaisesRegex(tick.ops.OpsError, 'decision_not_ready'):
                self.center_call('decide', runtime, **args)

        blocked('other-runtime')
        with self.store._transaction(write=True) as db:
            event = db.execute("SELECT seq, detail FROM events WHERE kind = 'authorization_runtime_rebound'").fetchone()
            broken = dict(json.loads(event['detail']), previousRuntimeId='unrelated')
            db.execute('UPDATE events SET detail = ? WHERE seq = ?', (json.dumps(broken), event['seq']))
        blocked()
        with self.store._transaction(write=True) as db:
            db.execute('UPDATE events SET detail = ? WHERE seq = ?', (event['detail'], event['seq']))
        decide = tick.ops.decide

        def pause_before_write(*pos, **kw):
            self.store.pause(scope='pool', target='pool', code='user_pause',
                             reason='hold', at=self.at)
            return decide(*pos, **kw)

        with patch.object(tick.ops, 'decide', pause_before_write):
            with self.assertRaisesRegex(tick.ops.OpsError, 'decision_not_ready'):
                self.center_call('decide', 'rt2', **args)
        for scope, target in [('pool', 'pool'), ('pool', 'pool2'), ('global', '')]:
            with self.subTest(target=target):
                self.store.pause(scope=scope, target=target, code='user_pause',
                                 reason='hold', at=self.at)
                blocked()
                label = f'{scope} {target}'.strip()
                reasons = self.center_call(runtime='rt2')['items'][0]['decisionBlockers']
                self.assertTrue(any(f'({label}, user_pause)' in b for b in reasons))
        self.check_state('NeedsDecision')

    def test_mentor_resume_after_smooth_renewal(self):
        # Issue #719: a NeedsDecision mentored attempt whose grant was
        # smoothly renewed (superseded, same boundary) must resume via
        # decide(continue) instead of deadlocking on authId equality.
        aid = self.pending_escalation()
        auth = self.store.authorization()
        self.store.renew_authorization(
            previous_auth_id=auth['authId'], repo=auth['repo'],
            provider_identity=auth['providerIdentity'],
            runtime_id=auth['runtimeId'],
            deadline_at=self.at + 3_600_000, max_starts=auth['maxStarts'],
            launch_mode=auth['launchMode'], write_scope=auth['writeScope'],
            budget=auth['budget'], scope=auth['scope'], at=self.at)
        entry = self.entry()
        self.assertNotIn('requiresTakeover', entry)
        item, = self.center_call()['items']
        self.assertTrue(item['authorizationOk'], item.get('decisionBlockers'))
        self.assertNotEqual(item.get('requiresTakeover'), True)
        self.assertEqual(item['attemptId'], aid)
        result = self.center_call('decide', 'rt', ids=[item['id']], scope='once',
                                  choice='continue', confirmed=True)
        self.assertEqual(result['decisionResult']['applied'], [item['id']])
        self.assertEqual(self.check_state('Running')['scheduler']['attemptId'], aid)

    def test_mentor_resume_renewal_before_decision_request(self):
        # Issue #719 primary ordering: the grant is renewed while the attempt
        # is still Running, BEFORE the escalation captures its conditions —
        # row.authId stays the superseded grant while captured.authId is the
        # renewal, and resume must still succeed through the audited chain.
        aid, _, _ = self.mentored_settle()
        auth = self.store.authorization()
        self.store.renew_authorization(
            previous_auth_id=auth['authId'], repo=auth['repo'],
            provider_identity=auth['providerIdentity'],
            runtime_id=auth['runtimeId'],
            deadline_at=self.at + 3_600_000, max_starts=auth['maxStarts'],
            launch_mode=auth['launchMode'], write_scope=auth['writeScope'],
            budget=auth['budget'], scope=auth['scope'], at=self.at)
        self.set_mentor_inbox(self.mentor_message('escalate', 'milestone', seq=3))
        self.run_tick('--execute')
        entry = self.check_state('NeedsDecision')
        detail = entry['ledger']['transitions'][-1]['detail']
        captured_auth = (detail.get('conditions') or {}).get('authId')
        recorded_auth = (entry['scheduler'].get('request') or {}).get('authId')
        self.assertNotEqual(recorded_auth, captured_auth)
        self.assertEqual(captured_auth, self.store.authorization()['authId'])
        item, = self.center_call()['items']
        self.assertTrue(item['authorizationOk'], item.get('decisionBlockers'))
        self.assertNotEqual(item.get('requiresTakeover'), True)
        self.assertEqual(item['attemptId'], aid)
        result = self.center_call('decide', 'rt', ids=[item['id']], scope='once',
                                  choice='continue', confirmed=True)
        self.assertEqual(result['decisionResult']['applied'], [item['id']])
        self.assertEqual(self.check_state('Running')['scheduler']['attemptId'], aid)

    def test_mentor_resume_revoke_and_fresh_authorize_stays_fail_closed(self):
        # Issue #719: revoke + a fresh authorize() before the escalation
        # captures conditions leaves no audited link from the attempt's
        # recorded grant to the new grant — fail closed, requiresTakeover.
        aid, _, _ = self.mentored_settle()
        auth = self.store.authorization()
        self.store.revoke_authorization(auth['authId'], actor='operator',
                                        reason='operator revoke', at=self.at)
        self.authorize(launch_mode='mentored', deadline_ms=3_600_000)
        self.set_mentor_inbox(self.mentor_message('escalate', 'milestone', seq=3))
        self.run_tick('--execute')
        entry = self.check_state('NeedsDecision')
        detail = entry['ledger']['transitions'][-1]['detail']
        captured_auth = (detail.get('conditions') or {}).get('authId')
        recorded_auth = (entry['scheduler'].get('request') or {}).get('authId')
        self.assertEqual(captured_auth, self.store.authorization()['authId'])
        self.assertNotEqual(recorded_auth, captured_auth)
        self.assertTrue(entry.get('requiresTakeover'))
        item, = self.center_call()['items']
        self.assertFalse(item['authorizationOk'])
        self.assertTrue(item.get('requiresTakeover'))
        self.assertTrue(item.get('decisionBlockers'))
        self.assertEqual(item['attemptId'], aid)
        with self.assertRaisesRegex(tick.ops.OpsError, 'decision_not_ready'):
            self.center_call('decide', 'rt', ids=[item['id']], scope='once',
                             choice='continue', confirmed=True)
        self.check_state('NeedsDecision')

    def test_expired_grant_needs_renewal_not_takeover(self):
        # An expired grant is renewable through renew_authorization, so a
        # NeedsDecision attempt blocked on it must NOT be flagged
        # requiresTakeover — only revoked/missing lineages are unrecoverable.
        self.pending_escalation()
        auth = self.store.authorization()
        self.at = auth['deadlineAt'] + 1
        entry = self.entry()
        self.assertNotIn('requiresTakeover', entry)
        # The expired row is still a renewable predecessor: superseding it
        # keeps the chain resolvable for the recorded attempt grant.
        self.store.renew_authorization(
            previous_auth_id=auth['authId'], repo=auth['repo'],
            provider_identity=auth['providerIdentity'],
            runtime_id=auth['runtimeId'],
            deadline_at=self.at + 3_600_000, max_starts=auth['maxStarts'],
            launch_mode=auth['launchMode'], write_scope=auth['writeScope'],
            budget=auth['budget'], scope=auth['scope'], at=self.at)
        self.assertNotIn('requiresTakeover', self.entry())
        self.assertEqual(self.store.resolve_authorization(auth['authId'])['authId'],
                         self.store.authorization()['authId'])

    def test_mentor_resume_after_revoke_stays_blocked_and_requires_takeover(self):
        # Issue #719: an explicit revoke is not a renewal — the attempt stays
        # fail-closed, flagged for manual takeover instead of spinning on
        # concurrency_full forever.
        aid = self.pending_escalation()
        auth = self.store.authorization()
        self.store.revoke_authorization(auth['authId'], actor='operator',
                                        reason='operator revoke', at=self.at)
        entry = self.entry()
        self.assertTrue(entry.get('requiresTakeover'))
        item, = self.center_call()['items']
        self.assertFalse(item['authorizationOk'])
        self.assertTrue(item.get('requiresTakeover'))
        self.assertTrue(item.get('decisionBlockers'))
        self.assertEqual(item['attemptId'], aid)
        with self.assertRaisesRegex(tick.ops.OpsError, 'decision_not_ready'):
            self.center_call('decide', 'rt', ids=[item['id']], scope='once',
                             choice='continue', confirmed=True)
        self.check_state('NeedsDecision')

    def test_mentor_escalate_resume_waits_for_newer_verdict_then_settles(self):
        aid, _, _ = self.mentored_settle()
        escalate = self.mentor_message('escalate', 'milestone', seq=3,
                                       summary='needs a human decision')
        self.set_mentor_inbox(escalate)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'NeedsDecision')

        def call(action, **request):
            return center.execute([self.state], dict(request, action=action), now=lambda: self.at)

        item, = call('snapshot')['items']
        self.assertEqual(item['kind'], 'decision')
        self.assertEqual(item['decision']['options'], ['continue'])
        self.assertIn('needs a human decision', item['decision']['evidence'])
        request = dict(ids=[item['id']], choice='continue', confirmed=True)
        with self.assertRaisesRegex(tick.ops.OpsError, 'confirmation_required'):
            call('decide', scope='project', **request)
        with patch.object(center, '_matching', return_value=[
                {'scope': 'all', 'choice': 'continue', 'id': 'prior'}]):
            self.assertEqual(call('recheck')['items'][0]['state'], 'NeedsDecision')
        result = call('decide', scope='once', **request)
        self.assertEqual(result['decisionResult']['applied'], [item['id']])
        self.assertEqual(self.entry()['scheduler']['attemptId'], aid)
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        # The same escalate message must not re-open the card after resume.
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['mentorGate'], 'mentor_escalate_resolved')
        self.assertNotIn('mentorDecision', facts)
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertNotIn('close', self.kinds())
        # A newer pre-delivery go is the only verdict that may settle.
        self.set_mentor_inbox(
            self.mentor_message('go', 'pre-delivery', seq=4, summary='ship it'),
            escalate)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertNotIn('close', self.kinds())
        self.assertNotIn('unbind', self.kinds())
        self.assertNotIn('mentorRecycle', self.store.attempt(aid)['worktree'])

    def test_mentor_stop_from_rebound_sender_settles_failed_and_recycles(self):
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message(
            'stop', 'milestone', seq=2, sender='term-mentor-2',
            summary='human said stop'))
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['completion']['reason'], 'mentor_stopped')
        self.assertEqual(facts['completion']['settled'], 'Failed')
        self.assertEqual(self.entry()['schedulerState'], 'Failed')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    def test_incomplete_checkpoint_idle_holds_then_gone_worker_fails(self):
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'milestone', seq=2))
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['mentorGate'], 'pre_delivery_go_required')
        self.assertIsNone(facts.get('completion'))
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.kinds())
        # The Worker terminal disappearing mid-checkpoint is decisive: fail
        # closed and let the normal recycle path release the Mentor pair.
        self.terminal_missing = True
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['completion']['reason'], 'mentor_checkpoint_incomplete')
        self.assertEqual(facts['completion']['settled'], 'Failed')
        self.assertEqual(self.entry()['schedulerState'], 'Failed')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    def test_pending_worker_checkpoint_supersedes_pre_delivery_go(self):
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(
            self.worker_checkpoint_message('pre-delivery', seq=4),
            self.mentor_message('go', 'pre-delivery', seq=3))
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['mentor']['pendingWorkerCheckpoint'], True)
        self.assertEqual(facts['mentorGate'], 'mentor_checkpoint_pending')
        self.assertIsNone(facts.get('completion'))
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.kinds())

    def test_worker_checkpoint_quoting_verdict_still_supersedes_go(self):
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(
            self.worker_checkpoint_message(
                'pre-delivery', seq=4, quote='verdict: go (quoted from Mentor)'),
            self.mentor_message('go', 'pre-delivery', seq=3))
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['mentor']['pendingWorkerCheckpoint'], True)
        self.assertEqual(facts['mentorGate'], 'mentor_checkpoint_pending')
        self.assertIsNone(facts.get('completion'))
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.kinds())

    def test_malformed_or_senderless_mentor_input_never_clears(self):
        aid, _, _ = self.mentored_settle()
        self.pair_calls.clear()
        go = self.mentor_message('go', 'pre-delivery', seq=2)
        cases = {
            'prose verdict': dict(go, body='note: verdict: go later\n'
                                            'checkpoint: pre-delivery\nship it'),
            'unknown verdict': dict(go, body='verdict: go-later\n'
                                             'checkpoint: pre-delivery\nship it'),
            'typo checkpoint stop': dict(
                go, body='verdict: stop\ncheckpoint: typo\nhalt everything'),
            'missing sender': dict(go, from_handle=''),
            'worker sender': dict(go, from_handle='term', subject='worker note'),
            'non-string body': dict(go, body=123),
            'foreign run': dict(go, run_id='run-other'),
        }
        for name, message in cases.items():
            with self.subTest(case=name):
                self.set_mentor_inbox(message)
                report = self.run_tick('--execute')
                facts, = report['reconciliation']
                self.assertEqual(facts['mentor']['verdict'], None)
                self.assertEqual(facts['mentorGate'], 'pre_delivery_go_required')
                self.assertIsNone(facts.get('completion'))
                self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.kinds())

    def test_mentor_inbox_error_fails_closed_even_when_worker_terminal_gone(self):
        aid, _, _ = self.mentored_settle()
        self.inbox_error = 'orchestration_inbox_down'
        self.terminal_missing = True
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['mentor']['available'], False)
        self.assertEqual(facts['mentorGate'], 'unavailable')
        self.assertIsNone(facts.get('completion'))
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.kinds())

    def test_worker_gone_proof_needs_full_active_pair_evidence(self):
        # #594 + #599 merge semantics: only a fully verified active pair
        # Mentor terminal leaves the gone-proof survivor scan. Degraded
        # residue or any missing/mismatched field keeps it counted as a
        # possible surviving agent, so the Worker absence stays unproven.
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'milestone', seq=2))
        self.terminal_missing = True
        self.pair_calls.clear()
        known = self.store.attempt(aid)['worktree']
        mentor = dict(known['mentor'])
        variants = {
            'degraded': {**mentor, 'status': 'degraded'},
            'empty handle': {**mentor, 'mentorHandle': ''},
            'no run': {**mentor, 'runId': None},
            'other worker': {**mentor, 'workerHandle': 'term-other'},
        }
        for name, broken in variants.items():
            with self.subTest(case=name):
                self.store.record_launch(aid, {'status': 'unconfirmed',
                    'worktree': {**known, 'mentor': broken}})
                report = self.run_tick('--execute')
                facts, = report['reconciliation']
                self.assertEqual(facts['error'], 'terminal_not_unique')
                self.assertIsNone(facts.get('completion'))
                self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.kinds())

    def test_worker_gone_proof_blocked_by_unrelated_terminal(self):
        # Even with a verified active pair, any other same-workspace
        # terminal still blocks the gone proof (#594 + #599 merge).
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'milestone', seq=2))
        self.terminal_missing = True
        self.extra_terminals = [{'worktreeId': 'repo-test::/test',
                                 'handle': 'term-bystander'}]
        self.pair_calls.clear()
        report = self.run_tick('--execute')
        facts, = report['reconciliation']
        self.assertEqual(facts['error'], 'terminal_not_unique')
        self.assertIsNone(facts.get('completion'))
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.kinds())

    def test_mentor_recycle_after_cancelled_attempt(self):
        aid, _, _ = self.mentored_settle()
        tick.ops.cancel(self.state, aid, termination='exited',
                        proof='worker process exited', reason='operator cancel',
                        at=self.at)
        self.assertEqual(self.entry()['schedulerState'], 'Cancelled')
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    def test_mentor_recycle_after_accepted_review_waits_for_delivery_proof(self):
        aid, _, head = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertFalse(self.pair_calls)
        self.assertNotIn('mentorRecycle', self.store.attempt(aid)['worktree'])
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.assertEqual(self.entry()['schedulerState'], 'Accepted')
        # Unproven delivery + active worktree: keep the Mentor TUI live (#628).
        self.run_tick('--execute')
        self.assertFalse(self.pair_calls)
        self.assertNotIn('mentorRecycle', self.store.attempt(aid)['worktree'])
        # Once taskflow records a proven delivery, recycle runs cleanly.
        tick.ledger.record_task_record(
            self.state, self.entry()['taskKey'],
            {'recordType': 'delivery', 'sourceAttemptId': aid,
             'merged': True, 'commit': head, 'headSha': head,
             'targetBranch': 'main', 'actor': 'operator'},
            at=self.at)
        self.run_tick('--execute')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    def test_mentor_recycle_after_accepted_worktree_archived(self):
        aid, _, head = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.run_tick('--execute')
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertFalse(self.pair_calls)
        self.tree['isArchived'] = True
        self.run_tick('--execute')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    def test_mentor_recycle_after_accepted_worktree_gone_and_transient_fails_closed(self):
        aid, _, head = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.run_tick('--execute')
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.pair_calls.clear()
        # Transient worktree.show failure must fail closed and keep Mentor live.
        self.worktree_show_response = {
            'ok': False, 'error': {'code': 'runtime_timeout'}}
        self.run_tick('--execute')
        self.assertFalse(self.pair_calls)
        self.assertNotIn('mentorRecycle', self.store.attempt(aid)['worktree'])
        # Confirmed absence (selector_not_found) triggers backstop recycle.
        self.worktree_show_response = {
            'ok': False, 'error': {'code': 'selector_not_found'}}
        self.run_tick('--execute')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    def test_mentor_recycle_after_rejected_review(self):
        aid, _, head = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.pair_calls.clear()
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertFalse(self.pair_calls)
        self.assertNotIn('mentorRecycle', self.store.attempt(aid)['worktree'])
        tick.ops.record_review(self.state, aid, verdict='rejected',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.assertEqual(self.entry()['schedulerState'], 'Rejected')
        self.run_tick('--execute')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])

    def test_mentor_wait_blocked_degrades_without_sending_the_prompt(self):
        # An unsatisfied tui-idle wait means something else owns the Mentor
        # screen; writing anyway would answer it, so the pair degrades.
        self.mentor_wait_outcomes = [{'satisfied': False,
                                      'blockedReason': 'trust_prompt'}]
        result, _ = self.mentored_launch()
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait',
                          'close', 'unbind', 'send'])
        self.assertEqual(self.mentor_wait_calls, 1)
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'],
                         'mentor_tui_idle_blocked: trust_prompt')
        self.assertEqual(mentor['workerPrompt'], 'degraded_single')
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_mentor_wait_timeout_retries_once_then_succeeds(self):
        self.mentor_wait_outcomes = [{'error': 'timeout'},
                                     {'satisfied': True}]
        result, _ = self.mentored_launch()
        self.assertEqual(self.mentor_wait_calls, 2)
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'wait',
                          'send', 'send'])
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'active')
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_mentor_wait_timeout_exhausts_and_degrades(self):
        self.mentor_wait_outcomes = [{'error': 'timeout'},
                                     {'error': 'timeout'}]
        result, _ = self.mentored_launch()
        self.assertEqual(self.mentor_wait_calls, 2)
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'wait',
                          'close', 'unbind', 'send'])
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'], 'mentor_wait_refused:timeout')
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_mentor_wait_timeout_with_dead_process_degrades_without_retry(self):
        # The retry gate mirrors expectedProcessActive: a Mentor whose process
        # is gone must not buy a second wait window (#586).
        self.mentor_wait_outcomes = [{'error': 'timeout'}]
        self.mentor_running = False
        result, _ = self.mentored_launch()
        self.assertEqual(self.mentor_wait_calls, 1)
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait',
                          'close', 'unbind', 'send'])
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'], 'mentor_process_not_running')
        self.assertEqual(mentor['workerPrompt'], 'degraded_single')
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_mentor_wait_non_timeout_refusal_does_not_retry(self):
        self.mentor_wait_outcomes = [{'error': 'terminal_handle_stale'}]
        result, _ = self.mentored_launch()
        self.assertEqual(self.mentor_wait_calls, 1)
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'],
                         'mentor_wait_refused:terminal_handle_stale')

    def test_missing_prompt_receipt_fails_closed_on_capable_host(self):
        # A host advertising terminal.prompt-delivery.v1 must return
        # send.prompt; an accepted send without one is a refused delivery,
        # never a silent pass (#586).
        self.prompt_delivery_capability = True
        self.prompt_receiptless = {self.MENTOR}
        result, _ = self.mentored_launch()
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'send',
                          'close', 'unbind', 'send'])
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'], 'agent_prompt_not_submitted')
        self.assertEqual(mentor['workerPrompt'], 'degraded_single')
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_mentor_turn_started_stage_skips_the_status_poll(self):
        # The settled receipt's turn_started stage is the host's own verdict;
        # no agentStatus poll is needed to mark the pair active.
        result, _ = self.mentored_launch()
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'active')
        # mentor_agent_status stays 'idle': only the receipt's turn_started
        # stage could have confirmed the turn, so no status poll ran.
        self.assertEqual(self.mentor_agent_status_calls, 0)

    def test_mentor_turn_without_receipt_stage_falls_back_to_status_poll(self):
        # Older hosts return no prompt receipt; the agent status must then
        # show the Mentor mid-turn before the pair may go active.
        self.send_prompt_stages = ['input_accepted']
        self.mentor_agent_status = 'working'
        result, _ = self.mentored_launch()
        mentor, _ = self.mentor_receipt(result['attemptId'])
        self.assertEqual(mentor['status'], 'active')
        self.assertGreaterEqual(self.mentor_agent_status_calls, 1)

    def test_mentor_turn_never_starting_degrades_the_pair(self):
        self.send_prompt_stages = ['input_accepted']
        self.mentor_agent_status = 'idle'
        self.enable_mentored()
        # The turn-confirm poll runs the full delivery window; the default
        # 60s test authorization would expire mid-poll and mask the degrade.
        self.store = tick.scheduler.open_store(self.state, clock=lambda: self.at)
        self.store.authorize(repo=self.auth['repo'], runtime_id='rt', max_starts=1,
                             deadline_at=NOW + 600000,
                             provider_identity=self.auth['providerIdentity'],
                             launch_mode='mentored')
        report = self.run_tick('--execute')
        self.assertEqual(report['result']['action'], 'launched')
        self.assertEqual(self.kinds(),
                         ['runCreate', 'mentorCreate', 'wait', 'send',
                          'close', 'unbind', 'send'])
        mentor, _ = self.mentor_receipt(report['result']['attemptId'])
        self.assertEqual(mentor['status'], 'degraded')
        self.assertEqual(mentor['reason'], 'agent_turn_not_started')
        self.assertEqual(mentor['workerPrompt'], 'degraded_single')
        self.assertEqual(self.entry()['schedulerState'], 'Running')


class WorkerTerminalRecycleTests(TickCase):
    """Issue #822: a settled attempt recycles its Worker terminal once the
    bound worktree is archived or gone."""

    def _accepted(self):
        wt, head = self.settle_ready()
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        aid = self.entry()['scheduler']['attemptId']
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head,
                               at=self.at)
        self.assertEqual(self.entry()['schedulerState'], 'Accepted')
        return aid

    def _ctx(self):
        return SimpleNamespace(
            root=self.state, transport=self.transport,
            args=SimpleNamespace(metadata='fake', runtime_id='rt',
                                 status_timeout=30, timeout=60))

    def test_archived_worktree_recycles_worker_terminal(self):
        aid = self._accepted()
        self.run_tick('--execute')
        self.assertEqual(self.terminal_closes, [])
        self.tree['isArchived'] = True
        report = self.run_tick('--execute')
        self.assertEqual(self.terminal_closes, [{'terminal': 'term'}])
        recycle = self.store.attempt(aid)['worktree']['workerRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue([f for f in report['reconciliation']
                         if f.get('workerRecyclePending')])
        # A later round finds nothing left: no close, no pending fact.
        self.terminal_closes.clear()
        report = self.run_tick('--execute')
        self.assertEqual(self.terminal_closes, [])
        self.assertFalse([f for f in report['reconciliation']
                          if f.get('workerRecyclePending')])

    def test_unarchived_worktree_keeps_worker_terminal(self):
        aid = self._accepted()
        report = self.run_tick('--execute')
        self.assertEqual(self.terminal_closes, [])
        self.assertNotIn('workerRecycle',
                         self.store.attempt(aid)['worktree'])
        self.assertFalse([f for f in report['reconciliation']
                          if f.get('workerRecyclePending')])

    def test_close_failure_stays_pending_and_retries(self):
        aid = self._accepted()
        self.tree['isArchived'] = True
        self.terminal_close_ok = False
        self.run_tick('--execute')
        recycle = self.store.attempt(aid)['worktree']['workerRecycle']
        self.assertFalse(recycle['closed'])
        self.terminal_close_ok = True
        self.run_tick('--execute')
        recycle = self.store.attempt(aid)['worktree']['workerRecycle']
        self.assertTrue(recycle['closed'])
        self.assertEqual(len(self.terminal_closes), 2)

    def test_gone_worktree_and_gone_terminal_settles_already_gone(self):
        aid = self._accepted()
        original = self.transport

        def gone(metadata, runtime, method, params, timeout,
                 orchestration_request_id=None):
            if method == 'worktree.show':
                return {'ok': False, 'error': {'code': 'selector_not_found'}}
            if method == 'terminal.list':
                return {'ok': False,
                        'error': {'code': 'worktree_not_found'}}
            if method == 'terminal.show':
                return {'ok': False,
                        'error': {'code': 'terminal_not_found'}}
            return original(metadata, runtime, method, params, timeout,
                            orchestration_request_id)

        self.terminal_close_ok = False
        with patch.object(self, 'transport', gone):
            self.run_tick('--execute')
        recycle = self.store.attempt(aid)['worktree']['workerRecycle']
        self.assertTrue(recycle['closed'])
        self.assertEqual(recycle['closeDetail'], 'already_gone')

    def test_recycle_pending_guards(self):
        aid = self._accepted()
        row = self.store.attempt(aid)
        ctx = self._ctx()
        task_key = row['taskKey']
        # A live holder of the same handle vetoes the close.
        self.assertFalse(mentor.worker_recycle_pending(
            row, ctx=ctx, task_key=task_key, live_handles={'term'}))
        # Non-terminal states never recycle, archived or not.
        self.tree['isArchived'] = True
        self.assertFalse(mentor.worker_recycle_pending(
            {**row, 'state': 'Running'}, ctx=ctx, task_key=task_key,
            live_handles=set()))
        # Unarchived worktree is not a teardown proof.
        self.tree['isArchived'] = False
        self.assertFalse(mentor.worker_recycle_pending(
            row, ctx=ctx, task_key=task_key, live_handles=set()))
        # Archived + no live holder + no recorded close: pending.
        self.tree['isArchived'] = True
        self.assertTrue(mentor.worker_recycle_pending(
            row, ctx=ctx, task_key=task_key, live_handles=set()))
        # A recorded close settles the receipt forever.
        closed = {**row, 'worktree': {**row['worktree'],
                                      'workerRecycle': {'closed': True}}}
        self.assertFalse(mentor.worker_recycle_pending(
            closed, ctx=ctx, task_key=task_key, live_handles=set()))
        # Missing holder proof fails closed.
        self.assertFalse(mentor.worker_recycle_pending(
            row, ctx=ctx, task_key=task_key, live_handles=None))

    def test_recycle_worker_terminal_fail_closed_guards(self):
        aid = self._accepted()
        row = self.store.attempt(aid)
        ctx = self.observe_round()
        ctx.execute = True
        ctx.store = self.store
        ctx.args.timeout = 60
        facts = {}
        # No holder proof: fail closed, no terminal.close.
        mentor.recycle_worker_terminal(ctx, row, facts,
                                       task_key=row['taskKey'],
                                       live_handles=None)
        self.assertEqual(self.terminal_closes, [])
        self.assertNotIn('workerRecycle', facts)
        # Unarchived worktree is not a teardown proof either.
        mentor.recycle_worker_terminal(ctx, row, facts,
                                       task_key=row['taskKey'],
                                       live_handles=set())
        self.assertEqual(self.terminal_closes, [])
        self.assertNotIn('workerRecycle', facts)
        # Archived + proven: the verified close lands and is receipted.
        self.tree['isArchived'] = True
        mentor.recycle_worker_terminal(ctx, row, facts,
                                       task_key=row['taskKey'],
                                       live_handles=set())
        self.assertEqual(self.terminal_closes, [{'terminal': 'term'}])
        self.assertTrue(facts['workerRecycle']['closed'])
        self.assertTrue(self.store.attempt(aid)['worktree']
                        ['workerRecycle']['closed'])


class WorkerTerminalRecycleMentoredTests(MentoredTickCase):
    """Issue #822: the Worker half follows the Mentor half, never races it."""

    def test_mentored_pair_recycles_worker_after_mentor(self):
        aid, _, head = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.run_tick('--execute')
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head,
                               at=self.at)
        tick.ledger.record_task_record(
            self.state, self.entry()['taskKey'],
            {'recordType': 'delivery', 'sourceAttemptId': aid,
             'merged': True, 'commit': head, 'headSha': head,
             'targetBranch': 'main', 'actor': 'operator'},
            at=self.at)
        self.tree['isArchived'] = True
        # Mentor half first: close + unbind, Worker untouched this tick.
        self.run_tick('--execute')
        self.assertEqual(self.kinds()[-2:], ['close', 'unbind'])
        self.assertEqual(self.pair_calls[-2][1], {'terminal': self.MENTOR})
        self.assertNotIn('workerRecycle', self.store.attempt(aid)['worktree'])
        # Next tick the Worker terminal closes through the same verified path.
        self.run_tick('--execute')
        closes = [params for kind, params in self.pair_calls
                  if kind == 'close']
        self.assertEqual(closes[-1], {'terminal': 'term'})
        recycle = self.store.attempt(aid)['worktree']['workerRecycle']
        self.assertTrue(recycle['closed'])
