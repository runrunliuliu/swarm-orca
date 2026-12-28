"""Mentored runtime-pair bookkeeping and terminal-gone explicit candidates."""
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
import auto_evolve_taskflow as taskflow
import auto_evolve_tick as tick
from auto_evolve_fixture import LifecycleCase, change, params, window
from auto_evolve_plan_fixture import NOW, issue, quota
from core.test_auto_evolve_plan import FakeTransport
from core.test_auto_evolve_scheduler import queue
from core.test_auto_evolve_taskflow import commit_file, git
from auto_evolve_tick_fixture import MentoredTickCase


class MentoredRuntimeTickTests(MentoredTickCase):

    def test_active_pair_upserts_runtime_row_and_recycle_releases_it(self):
        # The launch writes the durable mentored_pairs row; ReadyForReview
        # keeps it active, and terminal-state recycle patches it to released
        # under the same Run guard (#599, #617).
        aid, _, head = self.mentored_settle()
        worker_agent = self.creates[0][0]['startupAgent']
        upserts = [params for kind, params in self.runtime_pair_calls
                   if kind == 'upsert']
        self.assertEqual(len(upserts), 1)
        pair = upserts[0]['pair']
        self.assertEqual(pair['worktreeId'], 'repo-test::/test')
        self.assertEqual(pair['runId'], self.RUN)
        self.assertEqual(pair['source'], 'auto_evolve')
        self.assertEqual(pair['status'], 'active')
        self.assertEqual(pair['layout'], 'split')
        self.assertEqual(pair['workerAgent'], worker_agent)
        self.assertEqual(pair['mentorAgent'], 'codex')
        self.assertEqual(pair['mentorModel'], 'model2')
        self.assertEqual(pair['worker'],
                         {'handle': 'term', 'ptyId': 'pty-term',
                          'incarnationId': 'inc-term',
                          'executionHostId': 'local'})
        self.assertEqual(pair['mentor'],
                         {'handle': self.MENTOR, 'ptyId': 'pty-' + self.MENTOR,
                          'incarnationId': 'inc-' + self.MENTOR,
                          'executionHostId': 'local'})
        mentor, _ = self.mentor_receipt(aid)
        self.assertEqual(mentor['runtimePair'], 'synced')

        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertEqual([p for k, p in self.runtime_pair_calls if k == 'patch'], [])
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'Accepted')
        # Delivery still unproven: runtime pair stays active (#628).
        self.assertEqual([p for k, p in self.runtime_pair_calls if k == 'patch'], [])
        self.tree['isArchived'] = True
        self.run_tick('--execute')
        patches = [params for kind, params in self.runtime_pair_calls
                   if kind == 'patch']
        self.assertEqual(len(patches), 1)
        self.assertEqual(patches[0]['worktreeId'], 'repo-test::/test')
        self.assertEqual(patches[0]['runId'], self.RUN)
        self.assertEqual(patches[0]['patch']['status'], 'released')
        self.assertIsInstance(patches[0]['patch']['releasedAt'], int)
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertEqual(recycle['runtimePair'], 'released')

    def test_runtime_pair_sync_tolerates_a_host_without_the_methods(self):
        # An old host answers method_not_found: the pair still launches and
        # recycles, and the receipt records the unsupported markers (#599).
        missing = {'ok': False, 'error': {'code': 'method_not_found'}}
        self.pair_upsert_response = missing
        self.pair_list_response = missing
        aid, _, head = self.mentored_settle()
        mentor, _ = self.mentor_receipt(aid)
        self.assertEqual(mentor['status'], 'active')
        self.assertEqual(mentor['runtimePair'], 'unsupported')

        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.tree['isArchived'] = True
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'Accepted')
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])
        self.assertEqual(recycle['runtimePair'], 'unsupported')

    def test_runtime_pair_patch_run_mismatch_is_skipped_not_failed(self):
        # A re-enabled pair owns a new Run id; the stale recycle patch is a
        # guarded no-op recorded as skipped, never a recycle failure (#599).
        aid, _, head = self.mentored_settle()
        self.pair_patch_response = {
            'ok': False,
            'error': {'code': 'mentored_pair_run_mismatch'}}
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.tree['isArchived'] = True
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'Accepted')
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])
        self.assertEqual(recycle['runtimePair'],
                         'skipped:mentored_pair_run_mismatch')

    def test_ui_first_release_is_not_retried_or_rewritten(self):
        # The renderer released first while in ReadyForReview: Mentor terminal
        # gone, the Run already unbound and the runtime row released with its
        # original timestamp. Once the attempt reaches a terminal state,
        # recycle must settle on positive evidence — no repeat unbind (the
        # stale id would fence consumer_fenced forever) and no patch that
        # overwrites the UI's releasedAt (#599, #617).
        aid, _, head = self.mentored_settle()
        wid = 'repo-test::/test'
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')

        self.transport(None, None, 'orchestration.runUnbind',
                       {'run': self.RUN, 'from': 'term'}, 1)
        self.assertFalse(self.run_bound)
        self.mentor_terminal_live = False
        row = self.runtime_pairs[wid]
        row.update(status='released', releasedAt=111, updatedAt=self.at + 1)

        tick.ops.record_review(self.state, aid, verdict='accepted',
                               reviewer='reviewer', reviewed_head=head, at=self.at)
        self.pair_calls.clear()
        self.calls.clear()
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'Accepted')
        # Only the surface close ran; the unbind was skipped on runCurrent
        # evidence and the release patch on the already-released row.
        self.assertEqual(self.kinds(), ['close'])
        self.assertIn('orchestration.runCurrent', self.calls)
        self.assertNotIn('orchestration.mentoredPairPatch', self.calls)
        recycle = self.store.attempt(aid)['worktree']['mentorRecycle']
        self.assertTrue(recycle['closed'])
        self.assertTrue(recycle['unbound'])
        self.assertEqual(recycle['unbindDetail'], 'already_unbound')
        self.assertEqual(recycle['runtimePair'], 'already_released')
        self.assertEqual(self.runtime_pairs[wid]['releasedAt'], 111)
        # Settled: a later round owes no pair RPCs at all.
        self.pair_calls.clear()
        self.runtime_pair_calls.clear()
        self.run_tick('--execute')
        self.assertFalse(self.pair_calls)
        self.assertFalse(self.runtime_pair_calls)

    def test_explicit_candidate_verified_settles_when_worker_terminal_gone(self):
        # Regression: an explicit autoEvolveCandidate attempt whose launch
        # identity was already verified must still settle to ReadyForReview
        # when the Worker terminal exits before the next tick, rather than
        # deadlocking in Running forever.
        aid, _, _ = self.mentored_settle()
        self.set_mentor_inbox(self.mentor_message('go', 'pre-delivery', seq=2))
        self.terminal_missing = True
        self.run_tick('--execute')
        self.assertEqual(self.entry()['schedulerState'], 'ReadyForReview')
        self.assertEqual(self.store.attempt(aid)['state'], 'ReadyForReview')

    def test_explicit_candidate_unverified_still_blocks_when_terminal_gone(self):
        # Fail-closed invariant: if the launch identity was never verified
        # against the explicit candidate, a missing terminal must not settle.
        import auto_evolve_settlement as settlement
        row = {
            'attemptId': 'att-1',
            'poolId': 'pool1',
            'identityStatus': 'pending',
            'request': {'agent': 'codex', 'autoEvolveCandidate': {
                'agent': 'codex', 'poolId': 'pool1', 'modelId': 'm1',
            }},
        }
        attempt = {
            'attemptId': 'att-1',
            'worktree': {'terminalHandle': 'term'},
            'identity': {'status': 'pending'},
        }
        facts = {
            'terminal': {'handle': 'term', 'gone': True},
            'completion': {'verdict': 'ready'},
        }
        self.assertFalse(settlement._terminal_gone_settle(row, facts, attempt=attempt))
