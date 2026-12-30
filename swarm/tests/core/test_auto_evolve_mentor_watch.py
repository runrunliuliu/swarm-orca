"""First-plan-gate supervision of mentored pairs (issue #706).

The formal Worker prompt is a durable ``terminal.send`` mutation: its own
requestId receipt — never a pane-level turn status — proves the start. These
tests cover the per-tick watch: a late ``turn_started`` confirmed by
observation-only replay, the Mentor nudge and NeedsDecision escalation when
the first plan-gate never arrives, unprovable-start escalation, plan-gate
early exit, and the degraded/non-mentored no-ops.
"""

import auto_evolve_tick as tick
from auto_evolve_tick_fixture import MentoredTickCase


class MentorWatchTests(MentoredTickCase):

    OBSERVE_MS = 5_000
    CHECKPOINT_MS = 30_000

    def pending_launch(self, deadline_ms=600_000):
        """Mentored launch whose formal prompt stops at input_accepted."""
        self.config['mentorWatch'] = {
            'startupObserveMs': self.OBSERVE_MS,
            'firstCheckpointMs': self.CHECKPOINT_MS}
        self.send_prompt_stages = {
            '*': ['input_accepted', 'turn_started'],
            'term': ['input_accepted']}
        result, _ = self.mentored_launch(deadline_ms=deadline_ms)
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        aid = result['attemptId']
        _, worktree = self.mentor_receipt(aid)
        task = worktree['mentor']['workerTask']
        self.assertEqual(task['status'], 'pending')
        self.assertEqual(task['requestId'], aid + '-worker-task')
        return aid

    def worker_task(self, aid):
        _, worktree = self.mentor_receipt(aid)
        return worktree['mentor']['workerTask']

    def test_late_turn_started_confirmed_by_observation_replay(self):
        aid = self.pending_launch()
        request_id = aid + '-worker-task'
        # The host's durable receipt for the same requestId later reports
        # turn_started: the watch replays observation-only and confirms.
        self.prompt_replay_stages[request_id] = [
            'input_accepted', 'turn_started']
        self.advance(self.OBSERVE_MS / 1000 + 1)
        self.run_tick('--execute')
        task = self.worker_task(aid)
        self.assertEqual(task['status'], 'started')
        self.assertIn('turn_started', task['stages'])
        self.assertGreaterEqual(task['replays'], 1)
        self.assertIsNotNone(task['lastReplayAt'])
        # The replay reuses the recorded requestId: no second durable
        # mutation was ever created for the formal prompt.
        self.assertEqual(list(self.prompt_requests), [request_id])
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.orchestration_sends)

    def test_missing_plan_gate_nudges_mentor_then_needs_decision(self):
        aid = self.pending_launch()
        # Past the first-checkpoint window with no plan-gate post: one
        # durable nudge to the Mentor mailbox, still Running.
        self.advance(self.CHECKPOINT_MS / 1000 + 1)
        self.run_tick('--execute')
        task = self.worker_task(aid)
        self.assertEqual(task['status'], 'pending')
        self.assertEqual(task['nudge']['sent'], True)
        self.assertEqual(task['nudge']['requestId'], aid + '-mentor-nudge')
        self.assertEqual(len(self.orchestration_sends), 1)
        sent = self.orchestration_sends[0]
        self.assertEqual(sent['requestId'], aid + '-mentor-nudge')
        self.assertEqual(sent['params']['to'], self.MENTOR)
        self.assertEqual(sent['params']['run'], self.RUN)
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        # A full checkpoint window after the nudge with no verdict: the
        # watch escalates to NeedsDecision exactly once.
        self.advance(self.CHECKPOINT_MS / 1000 + 1)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'NeedsDecision')
        self.assertEqual(len(self.orchestration_sends), 1)
        # A later tick neither re-cards nor re-nudges: the recorded decision
        # dedupes across ticks and restarts (fresh Round, same store).
        self.advance(self.CHECKPOINT_MS / 1000 + 1)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'NeedsDecision')
        self.assertEqual(len(self.orchestration_sends), 1)
        task = self.worker_task(aid)
        self.assertEqual(task['decision']['key'], 'no_plan_gate')

    def test_started_but_slow_plan_gate_nudges_without_replays(self):
        # turn_started was proven at launch; only the first plan-gate is
        # late. The watch nudges the Mentor to verify progress and never
        # replays the terminal.send mutation (issue #706 AC #2).
        self.config['mentorWatch'] = {
            'startupObserveMs': self.OBSERVE_MS,
            'firstCheckpointMs': self.CHECKPOINT_MS}
        result, _ = self.mentored_launch(deadline_ms=600_000)
        aid = result['attemptId']
        task = self.worker_task(aid)
        self.assertEqual(task['status'], 'started')
        self.advance(self.CHECKPOINT_MS / 1000 + 1)
        self.run_tick('--execute')
        task = self.worker_task(aid)
        self.assertEqual(task['status'], 'started')
        self.assertEqual(task['replays'], 0)
        self.assertIsNone(task['lastReplayAt'])
        self.assertEqual(task['nudge']['sent'], True)
        self.assertEqual(len(self.orchestration_sends), 1)
        self.assertEqual(self.kinds().count('send'), 2)
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        # The same nudge-then-card path still applies to a proven start.
        self.advance(self.CHECKPOINT_MS / 1000 + 1)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'NeedsDecision')

    def test_continue_after_needs_decision_resumes_with_fresh_window(self):
        aid = self.pending_launch()
        self.advance(self.CHECKPOINT_MS / 1000 + 1)
        self.run_tick('--execute')
        self.advance(self.CHECKPOINT_MS / 1000 + 1)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'NeedsDecision')
        # Operator continue: back to Running, and the very next tick must
        # not re-card on the stale nudge_wait_over window (issue #706 AC #4).
        tick.ops.decide(
            self.state, aid, choice='continue',
            decided_by='operator:test', task_key=self.entry()['taskKey'],
            at=self.at)
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.advance(1)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertEqual(len(self.orchestration_sends), 1)
        # A full fresh checkpoint window later the watch may re-card.
        self.advance(self.CHECKPOINT_MS / 1000 + 1)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'NeedsDecision')
        self.assertEqual(self.worker_task(aid)['decision']['key'],
                         'no_plan_gate')

    def test_unproven_terminal_instance_escalates(self):
        aid = self.pending_launch()
        row = self.store.attempt(aid)
        known = dict(row['worktree'])
        receipt = dict(known['mentor'])
        task = dict(receipt['workerTask'])
        task['ptyId'] = None
        receipt['workerTask'] = task
        known['mentor'] = receipt
        self.store.record_launch(
            aid, {'status': 'unconfirmed', 'worktree': known}, at=self.at)
        self.advance(1)
        self.run_tick('--execute')
        task = self.worker_task(aid)
        self.assertEqual(task['status'], 'unknown')
        self.assertEqual(task['lastReplayError'], 'terminal_instance_unproven')
        self.assertEqual(self.entry()['schedulerState'], 'NeedsDecision')
        self.assertEqual(task['replays'], 0)

    def test_unreadable_terminal_listing_skips_replay_only(self):
        aid = self.pending_launch()
        original = self.transport

        def altered(metadata, runtime, method, params, timeout,
                    orchestration_request_id=None):
            if method == 'terminal.list':
                return {'ok': False, 'error': {'code': 'runtime_timeout'}}
            return original(
                metadata, runtime, method, params, timeout,
                orchestration_request_id=orchestration_request_id)

        self.transport = altered
        self.advance(self.OBSERVE_MS / 1000 + 1)
        self.run_tick('--execute')
        task = self.worker_task(aid)
        self.assertEqual(task['status'], 'pending')
        self.assertEqual(task['replays'], 0)
        self.assertIsNone(task['lastReplayAt'])
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_plan_gate_post_ends_watch_without_nudge(self):
        aid = self.pending_launch()
        self.set_mentor_inbox(self.worker_checkpoint_message('plan-gate', seq=1))
        self.advance(self.OBSERVE_MS / 1000 + 1)
        self.run_tick('--execute')
        task = self.worker_task(aid)
        self.assertIsNotNone(task['planGate'])
        self.assertEqual(task['planGate']['evidence'], 'plan-gate')
        self.assertEqual(task['status'], 'started')
        # Past the checkpoint window the watch stays done: no nudge, no card.
        self.advance(self.CHECKPOINT_MS / 1000 + 30)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.orchestration_sends)
        self.assertIsNone(self.worker_task(aid).get('decision'))

    def test_changed_terminal_instance_escalates_without_writes(self):
        aid = self.pending_launch()
        original = self.transport

        def altered(metadata, runtime, method, params, timeout,
                    orchestration_request_id=None):
            response = original(
                metadata, runtime, method, params, timeout,
                orchestration_request_id=orchestration_request_id)
            if method == 'terminal.list':
                for terminal in ((response.get('result') or {})
                                 .get('terminals') or []):
                    if isinstance(terminal, dict) \
                            and terminal.get('handle') == 'term':
                        terminal['ptyId'] = 'pty-replaced'
            return response

        self.transport = altered
        self.advance(1)
        self.run_tick('--execute')
        task = self.worker_task(aid)
        self.assertEqual(task['status'], 'unknown')
        self.assertEqual(task['lastReplayError'], 'terminal_instance_changed')
        self.assertEqual(self.entry()['schedulerState'], 'NeedsDecision')
        # Unprovable start: straight to the card, no Mentor nudge, and a
        # repeated tick does not re-card.
        self.assertFalse(self.orchestration_sends)
        self.advance(1)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'NeedsDecision')
        self.assertEqual(self.worker_task(aid)['decision']['key'],
                         'start_unprovable')

    def test_unproven_replay_safety_escalates_instead_of_writing(self):
        aid = self.pending_launch()
        row = self.store.attempt(aid)
        known = dict(row['worktree'])
        receipt = dict(known['mentor'])
        task = dict(receipt['workerTask'])
        task['replaySafe'] = False
        receipt['workerTask'] = task
        known['mentor'] = receipt
        self.store.record_launch(
            aid, {'status': 'unconfirmed', 'worktree': known}, at=self.at)
        self.advance(1)
        self.run_tick('--execute')
        task = self.worker_task(aid)
        self.assertEqual(task['status'], 'unknown')
        self.assertEqual(task['lastReplayError'], 'replay_unsafe')
        self.assertEqual(self.entry()['schedulerState'], 'NeedsDecision')
        self.assertFalse(self.orchestration_sends)

    def test_degraded_pair_keeps_pane_poll_without_watch(self):
        self.run_create_ok = False
        self.send_prompt_stages = {
            '*': ['input_accepted', 'turn_started'],
            'term': ['input_accepted']}
        result, _ = self.mentored_launch()
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        aid = result['attemptId']
        self.advance(40)
        self.run_tick('--execute')
        _, worktree = self.mentor_receipt(aid)
        self.assertEqual(worktree['mentor']['status'], 'degraded')
        self.assertNotIn('workerTask', worktree['mentor'])
        self.assertFalse(self.orchestration_sends)
        self.assertEqual(self.entry()['schedulerState'], 'Running')

    def test_non_mentored_attempt_is_untouched_by_the_watch(self):
        self.authorize(starts=1)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.advance(40)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'Running')
        self.assertFalse(self.orchestration_sends)
