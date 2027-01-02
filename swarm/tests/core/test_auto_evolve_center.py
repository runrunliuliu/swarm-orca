"""Exercise the decision center against real temporary M2 ledgers and stores."""

import json
import os
import sqlite3
from pathlib import Path
from unittest.mock import patch

import auto_evolve_center as center
import auto_evolve_evidence as evidence
import auto_evolve_goals as goals_module
import auto_evolve_lifecycle as lifecycle
import auto_evolve_live_config as live_config
import auto_evolve_ops as ops
import auto_evolve_plan as planner
import auto_evolve_record as record
import auto_evolve_scheduler as scheduler
from auto_evolve_fixture import change, verification
from auto_evolve_plan_fixture import NOW, issue, snapshot
from core.test_auto_evolve_ops import OpsCase

HOUR = 3_600_000


class CenterTests(OpsCase):
    def call(self, action='snapshot', **request):
        return center.execute(getattr(self, 'roots', [self.root]), dict(request, action=action),
                              now=lambda: self.at)

    def pending(self, case=None):
        case = case or self
        ops.request_decision(case.root, 'attempt-1', question='Which design?',
                             options=['a', 'b'], valid_until=NOW + 1000, at=self.at)

    def ledger_review_ready(self, attempt='attempt-1', policy=None, **change_fields):
        """A ReadyForReview attempt that exists only in the ledger."""
        ref = self.ledger_attempt(attempt, state='Running')
        lifecycle.record_worktree(self.root, ref, {'result': {'worktree': {
            'id': 'wt-%s' % attempt, 'path': '/tmp/wt-%s' % attempt,
            'branch': 'b', 'head': 'd' * 40}}})
        evidence.record_change(self.root, ref, change(attempt=attempt, **change_fields),
                               policy=policy)
        evidence.record_verification(self.root, ref, verification())
        evidence.submit_for_review(self.root, ref, policy=policy)
        return ref

    def confirm(self, scope, **overrides):
        request = dict(scope=scope, choice='a', confirmed=True,
                       ids=[item['id'] for item in self.call()['items']])
        return self.call('decide', **{**request, **overrides})

    def test_goals_save_refuses_invalid_goals_with_ops_error(self):
        # An unsupported goals payload must surface as the stable OpsError code,
        # never a NameError from the action handler.
        with self.assertRaisesRegex(ops.OpsError, 'goals_repo_required'):
            self.call('goals-save', goals=[])
        with self.assertRaisesRegex(ops.OpsError, 'project_not_found'):
            self.call('goals-save', repo='id:unknown', goals=[])

    def delivery_policy_doc(self, **overrides):
        policy = {'schemaVersion': 1, 'enabled': True, 'agent': 'codex',
                  'model': 'gpt-5.3-codex',
                  'target': {'repo': 'repo-test', 'remote': 'origin',
                             'branch': 'main'},
                  'allow': {'commit': True, 'pushSource': True,
                            'createPr': True}}
        policy.update(overrides)
        return policy

    def test_delivery_snapshot_reports_unconfigured_default(self):
        view = self.call('snapshot')
        self.assertEqual(len(view['delivery']), 1)
        entry = view['delivery'][0]
        self.assertEqual(entry['repo'], 'id:repo-test')
        self.assertFalse(entry['configured'])
        self.assertIsNone(entry['error'])
        policy = entry['policy']
        self.assertFalse(policy['enabled'])
        self.assertEqual(policy['source'], 'default')
        self.assertEqual(set(policy['allow'].values()), {False})

    def test_delivery_save_persists_and_survives_restart_read(self):
        import auto_evolve_delivery_policy as delivery_policy
        view = self.call('delivery-save', repo='id:repo-test',
                         policy=self.delivery_policy_doc())
        entry = view['delivery'][0]
        self.assertTrue(entry['configured'])
        self.assertTrue(entry['policy']['enabled'])
        self.assertEqual(entry['policy']['agent'], 'codex')
        self.assertEqual(entry['policy']['model'], 'gpt-5.3-codex')
        self.assertEqual(entry['policy']['target'],
                         {'repo': 'repo-test', 'remote': 'origin',
                          'branch': 'main'})
        self.assertEqual(entry['policy']['revision'], 1)
        # The on-disk document is what a fresh process resolves.
        loaded = delivery_policy.for_state_dir(self.root)
        self.assertTrue(loaded['enabled'])
        self.assertEqual(loaded['revision'], 1)
        self.assertEqual(loaded['allow']['merge'], False)
        self.assertEqual(loaded['allow']['closeIssue'], False)
        self.assertEqual(loaded['allow']['archiveAfter'], False)

    def test_delivery_save_bumps_revision_server_side(self):
        self.call('delivery-save', repo='id:repo-test',
                  policy=self.delivery_policy_doc(revision=99))
        view = self.call('delivery-save', repo='id:repo-test',
                         policy=self.delivery_policy_doc(enabled=False))
        self.assertEqual(view['delivery'][0]['policy']['revision'], 2)
        self.assertFalse(view['delivery'][0]['policy']['enabled'])

    def test_delivery_save_refusals(self):
        with self.assertRaisesRegex(ops.OpsError, 'delivery_repo_required'):
            self.call('delivery-save', policy=self.delivery_policy_doc())
        with self.assertRaisesRegex(ops.OpsError, 'delivery_policy_required'):
            self.call('delivery-save', repo='id:repo-test')
        with self.assertRaisesRegex(ops.OpsError,
                                    'delivery_policy_unknown_version'):
            self.call('delivery-save', repo='id:repo-test',
                      policy={'schemaVersion': 2})
        with self.assertRaisesRegex(ops.OpsError, 'project_not_found'):
            self.call('delivery-save', repo='id:unknown',
                      policy=self.delivery_policy_doc())
        wrong_repo = self.delivery_policy_doc(
            target={'repo': 'other/project', 'remote': 'origin',
                    'branch': 'main'})
        with self.assertRaisesRegex(ops.OpsError,
                                    'delivery_target_repo_mismatch'):
            self.call('delivery-save', repo='id:repo-test', policy=wrong_repo)

    def test_delivery_save_enabled_alone_keeps_every_allow_closed(self):
        view = self.call('delivery-save', repo='id:repo-test',
                         policy={'schemaVersion': 1, 'enabled': True,
                                 'target': {'repo': 'repo-test',
                                            'remote': 'origin',
                                            'branch': 'main'}})
        allow = view['delivery'][0]['policy']['allow']
        self.assertEqual(set(allow.values()), {False})

    def test_delivery_save_preserves_merge_train_block(self):
        # Issue #703 (AD8): the settings wire cannot express mergeTrain, so a
        # save that does not name the member keeps the effective block; an
        # explicit null is the only removal path.
        merge_policy = self.delivery_policy_doc(
            allow={'commit': True, 'pushSource': True, 'createPr': True,
                   'merge': True},
            mergeTrain={'plan': '/etc/peer-plan.json',
                        'stateDir': '/var/lib/merge-train'})
        self.call('delivery-save', repo='id:repo-test', policy=merge_policy)
        view = self.call('delivery-save', repo='id:repo-test',
                         policy=self.delivery_policy_doc(
                             allow={'commit': True, 'pushSource': True,
                                    'createPr': True, 'merge': True}))
        self.assertEqual(view['delivery'][0]['policy']['mergeTrain'],
                         {'plan': '/etc/peer-plan.json',
                          'stateDir': '/var/lib/merge-train'})
        view = self.call('delivery-save', repo='id:repo-test',
                         policy=dict(self.delivery_policy_doc(
                             allow={'commit': True, 'pushSource': True,
                                    'createPr': True, 'merge': True}),
                             mergeTrain=None))
        self.assertIsNone(view['delivery'][0]['policy']['mergeTrain'])

    def test_snapshot_includes_merge_train_projection(self):
        # Issue #717 (AD9 M1): a configured train surfaces a read-only view;
        # an unconfigured project contributes none (tab stays hidden).
        import tempfile
        from pathlib import Path
        train_state = tempfile.TemporaryDirectory()
        self.addCleanup(train_state.cleanup)
        policy = self.delivery_policy_doc(
            integration='pr',
            allow={'commit': True, 'pushSource': True, 'createPr': True,
                   'merge': True},
            mergeTrain={'plan': '/etc/peer-plan.json',
                        'stateDir': Path(train_state.name).as_posix()})
        self.call('delivery-save', repo='id:repo-test', policy=policy)
        view = self.call('snapshot')
        self.assertEqual(len(view['mergeTrain']), 1)
        train = view['mergeTrain'][0]
        self.assertTrue(train['enabled'])
        self.assertEqual(train['repo'], 'id:repo-test')
        self.assertEqual(train['state'], 'idle')

    def _merge_train_policy(self):
        import tempfile
        from pathlib import Path
        state = tempfile.TemporaryDirectory()
        self.addCleanup(state.cleanup)
        policy = self.delivery_policy_doc(
            integration='pr',
            allow={'commit': True, 'pushSource': True, 'createPr': True,
                   'merge': True},
            mergeTrain={'plan': '/etc/peer-plan.json',
                        'stateDir': Path(state.name).as_posix()})
        self.call('delivery-save', repo='id:repo-test', policy=policy)
        return Path(state.name)

    def test_merge_train_action_requires_confirmation_and_target(self):
        state = self._merge_train_policy()
        with self.assertRaisesRegex(ops.OpsError, 'merge_train_target_required'):
            self.call('merge-train', op='pause', repo='id:repo-test',
                      confirmed=True, policyRevision=1)
        with self.assertRaisesRegex(ops.OpsError,
                                    'merge_train_confirmation_required'):
            self.call('merge-train', op='pause', repo='id:repo-test',
                      targetBranch='main')
        with self.assertRaisesRegex(ops.OpsError, 'merge_train_target_mismatch'):
            self.call('merge-train', op='pause', repo='id:repo-test',
                      targetBranch='release', confirmed=True, policyRevision=1)
        with self.assertRaisesRegex(ops.OpsError,
                                    'merge_train_revision_required'):
            self.call('merge-train', op='pause', repo='id:repo-test',
                      targetBranch='main', confirmed=True)
        with self.assertRaisesRegex(ops.OpsError,
                                    'merge_train_revision_stale'):
            self.call('merge-train', op='pause', repo='id:repo-test',
                      targetBranch='main', confirmed=True, policyRevision=99)
        self.assertFalse((state / 'merge-train-paused.json').exists())
        self.call('merge-train', op='pause', repo='id:repo-test',
                  targetBranch='main', confirmed=True, policyRevision=1)
        self.assertTrue((state / 'merge-train-paused.json').is_file())

    def test_merge_train_action_requires_generation_for_row_writes(self):
        self._merge_train_policy()
        with self.assertRaisesRegex(ops.OpsError,
                                    'merge_train_generation_required'):
            self.call('merge-train', op='remove', repo='id:repo-test',
                      targetBranch='main', confirmed=True,
                      taskKey='a' * 64, requestKey='rk-1')

    def test_merge_train_reconcile_calls_settle_journal(self):
        # Reconcile applies journaled outcomes (settle_journal); it must not go
        # through MergeTrain.tick/drain/publish.
        self._merge_train_policy()
        import auto_evolve_merge_train
        with patch.object(auto_evolve_merge_train, 'settle_journal') as settle:
            self.call('merge-train', op='reconcile', repo='id:repo-test',
                      targetBranch='main')
        settle.assert_called_once()

    def test_merge_train_action_refuses_disabled_train(self):
        self.call('delivery-save', repo='id:repo-test',
                  policy=self.delivery_policy_doc(
                      integration='pr',
                      allow={'commit': True, 'pushSource': True,
                             'createPr': True, 'merge': True}))
        with self.assertRaisesRegex(ops.OpsError, 'merge_train_disabled'):
            self.call('merge-train', op='pause', repo='id:repo-test',
                      confirmed=True)

    def test_delivery_policy_is_isolated_per_state_dir(self):
        import tempfile
        from pathlib import Path
        other_tmp = tempfile.TemporaryDirectory()
        self.addCleanup(other_tmp.cleanup)
        other = Path(other_tmp.name)
        view = center.execute(
            [self.root, other],
            {'action': 'delivery-save', 'repo': 'id:repo-test',
             'policy': self.delivery_policy_doc()},
            now=lambda: self.at)
        self.assertEqual(len(view['delivery']), 2)
        saved = [entry for entry in view['delivery'] if entry['configured']]
        self.assertEqual(len(saved), 1)
        self.assertEqual(saved[0]['repo'], 'id:repo-test')
        self.assertFalse((other / 'delivery-policy.json').exists())
        # A malformed saved policy surfaces as an entry error, not a crash.
        (self.root / 'delivery-policy.json').write_text('{broken',
                                                      encoding='utf-8')
        snapshot = self.call('snapshot')
        entry = snapshot['delivery'][0]
        self.assertEqual(entry['error'], 'delivery_policy_unreadable')
        self.assertIsNone(entry['policy'])

    def accepted_delivery_item(self, policy=None):
        if policy is not None:
            # Stamp the enabled watermark before the acceptance so the
            # queue request lands pending, not backlog.
            import auto_evolve_delivery_queue as delivery_queue
            delivery_queue.sync_pending(self.root, policy=policy, at=self.at)
            self.at += 1000
        self.review_ready(risk='low')
        item = self.call()['items'][0]
        accepted = self.call('review', id=item['id'],
                             verdict='accepted')['items'][0]
        self.assertEqual(accepted['kind'], 'delivery')
        return accepted

    def test_delivery_claim_shares_the_queue_mutex(self):
        import auto_evolve_delivery_queue as delivery_queue
        doc = self.delivery_policy_doc()
        self.call('delivery-save', repo='id:repo-test', policy=doc)
        item = self.accepted_delivery_item(policy=doc)
        view = self.call('delivery-claim', id=item['id'])
        claim = view['deliveryClaimResult']
        self.assertTrue(claim['claimed'])
        self.assertEqual(claim['stage'], 'launching')
        # The launch intent is persisted BEFORE the renderer may create a
        # session: a lost settlement report can never mint a second one.
        state = delivery_queue.delivery_state(self.root, claim['taskKey'])
        self.assertEqual(state['stage'], 'launching')
        launch = state['detail']['launch']
        self.assertEqual(launch['phase'], 'intent')
        self.assertTrue(launch['manual'])
        self.assertEqual(launch['opKey'], claim['opKey'])
        # A second click while the lease lives is refused.
        # The claim event shifted snapshot ids, so re-resolve the item.
        fresh = next(i for i in view['items'] if i.get('kind') == 'delivery')
        with self.assertRaisesRegex(ops.OpsError, 'delivery_lease_held'):
            self.call('delivery-claim', id=fresh['id'])
        # Even after the lease lapses the unresolved intent refuses a manual
        # takeover — only the reconcile path may resolve it.
        self.at += delivery_queue.DEFAULT_LEASE_MS + 1
        with self.assertRaisesRegex(ops.OpsError,
                                    'delivery_launch_unresolved'):
            self.call('delivery-claim', id=fresh['id'])
        state = delivery_queue.delivery_state(self.root, claim['taskKey'])
        self.assertEqual(state['stage'], 'launching')
        self.assertEqual(state['detail']['launch']['phase'], 'intent')
        # The settlement write-back advances the shared stage and records the
        # manual launch so a lapsed lease reconciles, never relaunches.
        self.call('delivery-report', taskKey=claim['taskKey'],
                  generation=claim['generation'], opKey=claim['opKey'],
                  outcome={'state': 'launched'})
        state = delivery_queue.delivery_state(self.root, claim['taskKey'])
        self.assertEqual(state['stage'], 'running')
        self.assertEqual(state['detail']['launch']['phase'], 'turn')
        self.assertTrue(state['detail']['launch']['manual'])

    def test_delivery_claim_refuses_expired_background_intent(self):
        import auto_evolve_delivery_queue as delivery_queue
        doc = self.delivery_policy_doc()
        self.call('delivery-save', repo='id:repo-test', policy=doc)
        item = self.accepted_delivery_item(policy=doc)
        task_key = item.get('taskKey') or item['delivery']['taskKey']
        # A background launch claimed the request, wrote its intent, and its
        # lease then lapsed unresolved.
        first = delivery_queue.claim_delivery(
            self.root, task_key, holder='tick:rt', lease_ms=1000, at=self.at)
        self.assertTrue(first['claimed'])
        delivery_queue.advance_delivery(
            self.root, task_key, generation=first['generation'],
            op_key=first['opKey'], stage='launching',
            detail={'launch': {'phase': 'intent',
                               'opKey': first['opKey'],
                               'generation': first['generation']}},
            at=self.at)
        self.at += 2000
        # Queue writes shifted snapshot ids: re-resolve the delivery item.
        fresh = next(i for i in self.call()['items']
                     if i.get('kind') == 'delivery')
        with self.assertRaisesRegex(ops.OpsError,
                                    'delivery_launch_unresolved'):
            self.call('delivery-claim', id=fresh['id'])
        # The tick's own reconcile path may still take the claim over.
        takeover = delivery_queue.claim_delivery(
            self.root, task_key, holder='tick:rt2', lease_ms=1000,
            at=self.at)
        self.assertTrue(takeover['claimed'])
        self.assertTrue(takeover['takeover'])

    def test_delivery_report_uncertain_preserves_unproven_turn(self):
        import auto_evolve_delivery_queue as delivery_queue
        doc = self.delivery_policy_doc()
        self.call('delivery-save', repo='id:repo-test', policy=doc)
        item = self.accepted_delivery_item(policy=doc)
        claim = self.call('delivery-claim', id=item['id'])['deliveryClaimResult']
        self.assertTrue(claim['claimed'])
        # written/unconfirmed/unreported settlements cannot prove a turn:
        # the queue keeps phase ``sent`` under ``launching`` so a lapsed
        # lease reconciles by observation instead of trusting a turn.
        self.call('delivery-report', taskKey=claim['taskKey'],
                  generation=claim['generation'], opKey=claim['opKey'],
                  outcome={'state': 'uncertain'})
        state = delivery_queue.delivery_state(self.root, claim['taskKey'])
        self.assertEqual(state['stage'], 'launching')
        self.assertEqual(state['detail']['launch']['phase'], 'sent')
        self.assertTrue(state['detail']['launch']['manual'])

    def test_delivery_claim_without_request_proceeds_unqueued(self):
        item = self.accepted_delivery_item()
        view = self.call('delivery-claim', id=item['id'])
        self.assertEqual(view['deliveryClaimResult'],
                         {'claimed': False, 'reason': 'no_request'})

    def test_delivery_report_failed_blocks_for_retry(self):
        import auto_evolve_delivery_queue as delivery_queue
        doc = self.delivery_policy_doc()
        self.call('delivery-save', repo='id:repo-test', policy=doc)
        item = self.accepted_delivery_item(policy=doc)
        claim = self.call('delivery-claim', id=item['id'])['deliveryClaimResult']
        self.assertTrue(claim['claimed'])
        self.call('delivery-report', taskKey=claim['taskKey'],
                  generation=claim['generation'], opKey=claim['opKey'],
                  outcome={'state': 'failed', 'reason': 'paste-timeout'})
        state = delivery_queue.delivery_state(self.root, claim['taskKey'])
        self.assertEqual(state['stage'], 'blocked')
        self.assertEqual(state['lastError']['code'], 'paste-timeout')
        # A stale write-back is refused: the generation no longer matches.
        with self.assertRaisesRegex(ops.OpsError, 'delivery_generation_stale'):
            self.call('delivery-report', taskKey=claim['taskKey'],
                      generation=claim['generation'] + 1,
                      opKey='dq-other', outcome={'state': 'launched'})

    def test_delivery_queue_projection_rides_the_item(self):
        # AD6 (issue #701): the sanitized queue view reaches the snapshot item
        # with stage bucket, agent/model, PR facts and server-side operations.
        import auto_evolve_delivery_queue as delivery_queue
        doc = self.delivery_policy_doc()
        self.call('delivery-save', repo='id:repo-test', policy=doc)
        item = self.accepted_delivery_item(policy=doc)
        task_key = item.get('taskKey') or item['delivery']['taskKey']
        delivery_queue.sync_task(self.root, task_key, policy=doc, at=self.at)
        view = self.call('snapshot')
        shown = next(i for i in view['items']
                     if i.get('taskKey') == task_key)
        queue = shown['deliveryQueue']
        self.assertEqual((queue['stage'], queue['bucket']), ('pending', 'queued'))
        self.assertEqual(queue['agent'], 'codex')
        self.assertEqual(queue['model'], 'gpt-5.3-codex')
        self.assertEqual(queue['target']['branch'], 'main')
        self.assertTrue(queue['requestKey'])
        self.assertNotIn('worktree', queue)
        # Claim -> executing with the persisted launch intent and live lease.
        claim = self.call('delivery-claim', id=shown['id'])['deliveryClaimResult']
        self.assertTrue(claim['claimed'])
        view = self.call('snapshot')
        shown = next(i for i in view['items']
                     if i.get('taskKey') == task_key)
        queue = shown['deliveryQueue']
        self.assertEqual((queue['stage'], queue['bucket']),
                         ('launching', 'executing'))
        self.assertEqual(queue['launch']['phase'], 'intent')
        self.assertTrue(queue['lease']['live'])
        self.assertEqual(queue['operations'], [])
        # A failed settlement blocks with a retry operation; a human-needed
        # code additionally raises the attention flag.
        self.call('delivery-report', taskKey=claim['taskKey'],
                  generation=claim['generation'], opKey=claim['opKey'],
                  outcome={'state': 'failed',
                           'reason': 'delivery_agent_unconfigured'})
        view = self.call('snapshot')
        shown = next(i for i in view['items']
                     if i.get('taskKey') == task_key)
        queue = shown['deliveryQueue']
        self.assertEqual((queue['stage'], queue['bucket']), ('blocked', 'blocked'))
        self.assertEqual(queue['operations'], ['retry'])
        self.assertTrue(queue['humanNeeded'])
        self.assertEqual(queue['attention'], 'delivery_agent_unconfigured')
        self.assertEqual(queue['lastStage'], 'launching')

    def test_delivery_promote_and_retry_actions(self):
        import auto_evolve_delivery_queue as delivery_queue
        doc = self.delivery_policy_doc()
        # Accepted before the policy existed: the first enabled sync lands
        # the request on backlog, which only an explicit promote releases.
        item = self.accepted_delivery_item()
        task_key = item.get('taskKey') or item['delivery']['taskKey']
        self.call('delivery-save', repo='id:repo-test', policy=doc)
        # Watermark strictly after the acceptance keeps the request backlog.
        self.at += 1000
        delivery_queue.sync_pending(self.root, policy=doc, at=self.at,
                                    claim=False)
        view = self.call('snapshot')
        shown = next(i for i in view['items']
                     if i.get('taskKey') == task_key)
        queue = shown['deliveryQueue']
        self.assertEqual((queue['stage'], queue['bucket']), ('backlog', 'queued'))
        self.assertEqual(queue['operations'], ['promote'])
        # A stale requestKey is refused server-side.
        with self.assertRaisesRegex(ops.OpsError, 'delivery_request_mismatch'):
            self.call('delivery-promote', id=shown['id'],
                      requestKey='dq-bogus')
        promoted = self.call('delivery-promote', id=shown['id'],
                             requestKey=queue['requestKey'])
        self.assertEqual(promoted['deliveryQueueResult']['stage'], 'pending')
        self.assertEqual(
            delivery_queue.delivery_state(self.root, task_key)['stage'],
            'pending')
        # Queue ops append history, which shifts snapshot ids: re-resolve.
        shown = next(i for i in promoted['items']
                     if i.get('taskKey') == task_key)
        # Block the request, then retry requeues the SAME requestKey.
        claim = self.call('delivery-claim', id=shown['id'])[
            'deliveryClaimResult']
        self.assertTrue(claim['claimed'])
        self.call('delivery-report', taskKey=claim['taskKey'],
                  generation=claim['generation'], opKey=claim['opKey'],
                  outcome={'state': 'failed', 'reason': 'paste-timeout'})
        view = self.call('snapshot')
        shown = next(i for i in view['items']
                     if i.get('taskKey') == task_key)
        queue = shown['deliveryQueue']
        self.assertEqual(queue['stage'], 'blocked')
        self.assertFalse(queue['humanNeeded'])
        retried = self.call('delivery-retry', id=shown['id'],
                            requestKey=queue['requestKey'])
        self.assertEqual(retried['deliveryQueueResult']['retried'], True)
        state = delivery_queue.delivery_state(self.root, task_key)
        self.assertEqual((state['stage'], state['requestKey']),
                         ('pending', queue['requestKey']))
        # Promoting a non-backlog request refuses with the stable code.
        shown = next(i for i in retried['items']
                     if i.get('taskKey') == task_key)
        with self.assertRaisesRegex(ops.OpsError, 'delivery_not_backlog'):
            self.call('delivery-promote', id=shown['id'],
                      requestKey=queue['requestKey'])

    def test_diagnostics_sidecar_is_correlated_and_fail_open(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            sidecar = os.path.join(tmp, 'diag', 'req.ndjson')
            env = {
                'AUTO_EVOLVE_CENTER_REQUEST_ID': 'req-test-0001',
                'AUTO_EVOLVE_CENTER_TRIGGER': 'page-action',
                'AUTO_EVOLVE_CENTER_DIAGNOSTICS_FILE': sidecar,
            }
            with patch.dict(os.environ, env):
                view = self.call('snapshot')
            self.assertIn('items', view)
            with open(sidecar, encoding='utf-8') as handle:
                records = [json.loads(line) for line in handle if line.strip()]
            stages = {record['stage'] for record in records}
            self.assertIn('total', stages)
            self.assertIn('snapshot', stages)
            self.assertTrue(records)
            self.assertTrue(all(
                record['type'] == 'auto-evolve-center.python'
                and record['requestId'] == 'req-test-0001'
                and record['trigger'] == 'page-action'
                for record in records
            ))
            # An unwritable sidecar target must never break the request path.
            with patch.dict(os.environ, {**env, 'AUTO_EVOLVE_CENTER_DIAGNOSTICS_FILE': tmp}):
                self.assertIn('items', self.call('snapshot'))

    def test_serve_stdio_reuses_one_process_and_correlates_sidecars(self):
        import subprocess
        import sys
        import tempfile
        script = os.path.join(os.path.dirname(center.__file__), 'auto_evolve_center.py')
        with tempfile.TemporaryDirectory() as tmp:
            sidecar = os.path.join(tmp, 'req-serve.ndjson')
            proc = subprocess.Popen(
                [sys.executable, '-B', script, '--serve-stdio'],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, text=True)
            try:
                envelope = {
                    'stateDirs': [str(self.root)],
                    'request': {'action': 'snapshot'},
                    'requestId': 'req-serve-1',
                    'trigger': 'feed-poll',
                    'diagnosticsFile': sidecar,
                }
                proc.stdin.write(json.dumps(envelope) + '\n')
                proc.stdin.flush()
                first = json.loads(proc.stdout.readline())
                self.assertTrue(first['ok'])
                self.assertIn('items', first['result'])
                # A second request on the same process proves the loop persists.
                proc.stdin.write(json.dumps(dict(
                    envelope, request={'action': 'goals-index'})) + '\n')
                proc.stdin.flush()
                second = json.loads(proc.stdout.readline())
                self.assertTrue(second['ok'])
                self.assertIsInstance(second['result'], list)
                # A failing request still answers one line and the loop lives on.
                proc.stdin.write(json.dumps(dict(
                    envelope, request={'action': 'bogus'})) + '\n')
                proc.stdin.flush()
                third = json.loads(proc.stdout.readline())
                self.assertFalse(third['ok'])
                self.assertTrue(third['error'])
            finally:
                proc.stdin.close()
                proc.wait(timeout=15)
                proc.stderr.close()
            self.assertEqual(proc.returncode, 0)
            with open(sidecar, encoding='utf-8') as handle:
                records = [json.loads(line) for line in handle if line.strip()]
            self.assertTrue(records)
            self.assertTrue(all(
                record['requestId'] == 'req-serve-1'
                and record['trigger'] == 'feed-poll'
                for record in records
            ))

    def test_group_rechecks_each_head_and_rejects_replayed_preview(self):
        other = OpsCase()
        other.setUp()
        self.addCleanup(other.doCleanups)
        self.roots = [self.root, other.root]
        self.paired()
        ref = other.paired()
        self.pending()
        self.pending(other)
        items = self.call()['items']
        self.assertEqual(len({i['decision']['key'] for i in items}), 1)
        ids = [i['id'] for i in items]
        lifecycle.record_worktree(other.root, ref, {'result': {'worktree': {'head': 'd' * 40}}})
        view = self.confirm('all', ids=ids)
        self.assertEqual([i['state'] for i in view['items']], ['Running', 'NeedsDecision'])
        with self.assertRaisesRegex(ops.OpsError, 'stale_decision'):
            self.confirm('all', ids=ids)
        self.assertEqual(len(self.call()['policies']), 1)

    def test_partial_apply_still_records_history(self):
        other = OpsCase()
        other.setUp()
        self.addCleanup(other.doCleanups)
        self.roots = [self.root, other.root]
        self.paired()
        other.paired()
        self.pending()
        self.pending(other)
        ids = [item['id'] for item in self.call()['items']]
        original = ops.decide
        calls = []

        def decide_once(root, attempt_id, **kwargs):
            calls.append(attempt_id)
            if len(calls) == 2:
                raise ops.OpsError('transition_not_allowed')
            return original(root, attempt_id, **kwargs)

        with patch.object(ops, 'decide', side_effect=decide_once):
            view = self.confirm('all', ids=ids)
        self.assertEqual(sorted(item['state'] for item in view['items']),
                         ['NeedsDecision', 'Running'])
        self.assertEqual(len(view['policies']), 1)
        # The decide receipt names each submitted id's verdict (#394).
        result = view['decisionResult']
        self.assertEqual(result['scope'], 'all')
        self.assertEqual(result['choice'], 'a')
        self.assertEqual(sorted(result['ids']), sorted(ids))
        self.assertEqual(len(result['applied']), 1)
        self.assertEqual(sorted(result['outcomes'].values()),
                         ['applied', 'apply_failed'])
        self.assertEqual(set(result['outcomes']), set(ids))

    def test_decide_reports_applied_outcome_per_item(self):
        self.paired()
        self.pending()
        item_id = self.call()['items'][0]['id']
        view = self.confirm('once')
        result = view['decisionResult']
        self.assertEqual(result['outcomes'], {item_id: 'applied'})
        self.assertEqual(result['applied'], [item_id])
        # A later snapshot carries no receipt: it is a decide-only field.
        self.assertNotIn('decisionResult', self.call())

    def test_generic_single_option_stays_notification(self):
        self.paired()
        ops.request_decision(self.root, 'attempt-1', question='Proceed?',
                             options=['continue'], valid_until=NOW + 1000, at=self.at)
        self.assertEqual(self.call()['items'][0]['kind'], 'notification')

    def test_project_policy_applies_only_until_revoked(self):
        self.paired()
        self.pending()
        with self.assertRaisesRegex(ops.OpsError, 'confirmation_required'):
            self.confirm('project', confirmed=False)
        policy = self.confirm('project')['policies'][0]
        self.pending()
        self.assertEqual(self.call('recheck')['items'][0]['state'], 'Running')
        self.pending()
        old = self.call()['items'][0]['id']
        self.call('revoke', id=policy['id'])
        with self.assertRaisesRegex(ops.OpsError, 'stale_decision'):
            self.confirm('once', ids=[old])
        self.assertEqual(self.call('recheck')['items'][0]['state'], 'NeedsDecision')

    def test_deny_never_resumes_and_once_does_not_persist_permission(self):
        self.paired()
        self.pending()
        self.confirm('deny')
        with self.assertRaisesRegex(ops.OpsError, 'policy_denied'):
            self.confirm('once')
        self.assertEqual(self.confirm('once', choice='b')['items'][0]['state'], 'Running')
        self.pending()
        self.assertEqual(self.call('recheck')['items'][0]['state'], 'NeedsDecision')

    def test_pause_and_expiry_fail_closed(self):
        self.paired()
        self.pending()
        preview = self.call()['items'][0]
        self.call('pause')
        with self.assertRaises(ops.OpsError):
            self.confirm('all', ids=[preview['id']])
        self.at += 1000
        self.assertEqual(self.call()['items'][0]['kind'], 'notification')
        self.assertEqual(self.scheduler_state('attempt-1'), 'NeedsDecision')

    def test_verified_low_risk_review_is_not_a_merge(self):
        self.review_ready(risk='low')
        item = self.call()['items'][0]
        self.assertEqual(item['kind'], 'review')
        result = self.call('review', id=item['id'], verdict='accepted')
        accepted = result['items'][0]
        self.assertEqual((accepted['state'], accepted['kind'], accepted['merged']),
                         ('Accepted', 'delivery', None))
        delivery = accepted['delivery']
        url = 'https://github.com/example/project/pull/42'
        (self.root / 'auto-evolve-center.json').write_text(json.dumps({
            'schemaVersion': 1, 'scriptPath': center.__file__, 'stateDirs': [str(self.root)]}))
        with patch.dict(os.environ, {'ORCA_USER_DATA_PATH': str(self.root)}, clear=True):
            record._run(record._parser().parse_args([
                'record-merge', '--task-key', delivery['taskKey'], '--attempt-id',
                delivery['attemptId'], '--reviewed-head', delivery['reviewedHead'],
                '--commit', 'd' * 40, '--pr-url', url]))
        merged = self.call()['items'][0]
        self.assertEqual((merged['merged'], merged['mergePrUrl'], merged['mergeCommit']),
                         (True, url, 'd' * 40))

    def test_missing_risk_is_not_low(self):
        self.review_ready()
        self.assertEqual(self.call()['items'][0]['kind'], 'notification')

    def test_classified_risk_review_reaches_review_stream(self):
        # #673: medium/high risk no longer hides the review entry; the risk
        # level rides on the item so the UI can flag it.
        for risk, verdict in (('medium', 'accepted'), ('high', 'rejected')):
            with self.subTest(risk=risk):
                case = OpsCase()
                case.setUp()
                self.addCleanup(case.doCleanups)
                case.review_ready(risk=risk)
                view = center.execute([case.root], {'action': 'snapshot'},
                                      now=lambda: case.at)
                item = view['items'][0]
                self.assertEqual((item['kind'], item['risk']), ('review', risk))
                after = center.execute(
                    [case.root],
                    {'action': 'review', 'id': item['id'], 'verdict': verdict},
                    now=lambda: case.at)
                self.assertEqual(after['items'][0]['state'],
                                 'Accepted' if verdict == 'accepted' else 'Rejected')

    def test_snapshot_carries_display_fields_and_per_pool_stops(self):
        ref = self.review_ready(risk='low')
        ops.record_review(self.root, 'attempt-1', verdict='accepted',
                          reviewer='operator', reviewed_head='c' * 40, at=self.at)
        evidence.record_merge(self.root, ref, {'merged': True, 'commit': 'd' * 40},
                              at=self.at)
        self.store.pause(scope='pool', target='pool', code='admission_unverified',
                         reason='admission check failed', at=self.at)
        self.store.pause(scope='pool', target='other-pool', code='pool_cooldown',
                         reason='cooling down', at=self.at)
        view = self.call()
        item = view['items'][0]
        self.assertEqual(item['project'], 'example/project')
        self.assertEqual(item['poolId'], 'pool')
        self.assertEqual(item['agent'], 'pi')
        self.assertEqual(item['modelId'], 'model')
        self.assertTrue(item['issueUrl'].endswith('/issues/123'))
        self.assertIsNotNone(item['activityAt'])
        self.assertIsNotNone(item['durationMs'])
        self.assertIs(item['merged'], True)
        self.assertEqual(item['mergeCommit'], 'd' * 40)
        self.assertEqual(view['runs'][0]['project'], 'example/project')
        stops = {(stop['scope'], stop['target'], stop['code']) for stop in view['stops']}
        self.assertIn(('pool', 'pool', 'admission_unverified'), stops)
        self.assertIn(('pool', 'other-pool', 'pool_cooldown'), stops)
        pool_stop = next(stop for stop in view['stops'] if stop['target'] == 'pool')
        self.assertEqual(pool_stop['reason'], 'admission check failed')
        self.assertIsNotNone(pool_stop['triggeredAt'])
        self.assertIn('晨报', view['report']['reports'][0]['markdown'])
        self.assertEqual(view['report']['reports'][0]['project'], 'example/project')

    def test_changed_evidence_cannot_be_reviewed_from_an_old_card(self):
        ref = self.review_ready(risk='low')
        preview = self.call()['items'][0]
        verification = self.attempt(ref)['evidence']['verification'][-1]
        path = self.root / 'ledger' / 'tasks' / ref['taskKey'] / verification['path']
        path.write_text('{}')
        with self.assertRaisesRegex(ops.OpsError, 'stale_review'):
            self.call('review', id=preview['id'], verdict='accepted')
        self.assertEqual(self.scheduler_state('attempt-1'), 'ReadyForReview')

    def test_ledger_only_ready_for_review_enters_review_stream(self):
        self.ledger_review_ready(risk='low')
        item = self.call()['items'][0]
        self.assertEqual(item['kind'], 'review')
        self.assertEqual(item['verificationCommand'], 'tests/run_offline.sh')

    def test_ready_for_review_and_delivery_expose_project_restart_hint(self):
        policy = {
            'restartRules': [{
                'id': 'orca-runtime',
                'paths': ['orca/'],
                'restartScope': 'orca-gui',
                'restartLevel': 'required',
                'e2eLevel': 'required',
                'afterMerge': True,
                'targets': ['orca-gui'],
                'hint': '合并后重启 Orca GUI',
                'checklist': ['运行隔离 E2E', '合并后重启 Orca GUI'],
            }],
        }
        self.ledger_review_ready(
            risk='low', policy=policy,
            changedPaths=[{'path': 'orca/src/renderer/app.tsx'}])
        item = self.call()['items'][0]
        self.assertEqual(item['kind'], 'review')
        self.assertEqual(item['restartScope'], 'orca-gui')
        self.assertEqual(item['deliveryHint']['ruleIds'], ['orca-runtime'])
        self.assertEqual(item['deliveryHint']['e2eLevel'], 'required')
        accepted = self.call('review', id=item['id'], verdict='accepted')['items'][0]
        self.assertEqual(accepted['kind'], 'delivery')
        self.assertEqual(accepted['delivery']['restartScope'], 'orca-gui')
        self.assertEqual(accepted['delivery']['deliveryHint']['checklist'],
                         ['运行隔离 E2E', '合并后重启 Orca GUI'])

    def test_multi_project_center_isolates_custom_policy_per_state_dir(self):
        import tempfile
        from pathlib import Path
        import auto_evolve_project_policy as project_policy

        other_tmp = tempfile.TemporaryDirectory()
        self.addCleanup(other_tmp.cleanup)
        other = Path(other_tmp.name)
        custom = {
            'docsOnlyRoots': ['guides/'],
            'emptySelection': {'exitCode': 5, 'commandContains': ['pytest', '--collect-only']},
        }
        project_policy.save_for_state_dir(self.root, custom)
        # Non-swarm repo in self.root uses custom docsOnlyRoots + emptySelection.
        ref_a = self.ledger_attempt('attempt-a', state='Running')
        lifecycle.record_worktree(self.root, ref_a, {'result': {'worktree': {
            'id': 'wt-a', 'path': '/tmp/wt-a', 'branch': 'b', 'head': 'd' * 40}}})
        evidence.record_change(
            self.root, ref_a,
            change(attempt='attempt-a', risk='low', changedPaths=[{'path': 'guides/a.md'}]),
            policy=custom)
        evidence.record_verification(
            self.root, ref_a,
            verification(command='pytest --collect-only', exitCode=5, passed=False))
        evidence.submit_for_review(self.root, ref_a, policy=custom)
        # Second project in `other` has no custom policy: guides/a.md + pytest exit 5 must NOT pass.
        saved_root = self.root
        try:
            self.root = other
            ref_b = self.ledger_attempt('attempt-b', state='Running')
        finally:
            self.root = saved_root
        lifecycle.record_worktree(other, ref_b, {'result': {'worktree': {
            'id': 'wt-b', 'path': '/tmp/wt-b', 'branch': 'b', 'head': 'd' * 40}}})
        evidence.record_change(
            other, ref_b,
            change(attempt='attempt-b', risk='low', changedPaths=[{'path': 'guides/a.md'}]),
            policy=custom)
        evidence.record_verification(
            other, ref_b,
            verification(command='pytest --collect-only', exitCode=5, passed=False))
        evidence.submit_for_review(other, ref_b, policy=custom)

        snap = center.execute([self.root, other], {'action': 'snapshot'}, now=lambda: self.at)
        review_item = next(
            i for i in snap['items']
            if i['kind'] == 'review')
        self.assertEqual(review_item['verificationCommand'], 'pytest --collect-only')
        # Only one review item (self.root); other's item stays notification because
        # custom policy did not bleed into `other`.
        self.assertEqual(sum(1 for i in snap['items'] if i['kind'] == 'review'), 1)
        after = center.execute(
            [self.root, other],
            {'action': 'review', 'id': review_item['id'], 'verdict': 'accepted'},
            now=lambda: self.at)
        self.assertEqual(sum(1 for i in after['items'] if i['kind'] == 'delivery'), 1)

    def test_ledger_only_review_accept_reaches_delivery(self):
        ref = self.ledger_review_ready(risk='low')
        item = self.call()['items'][0]
        accepted = self.call('review', id=item['id'], verdict='accepted')['items'][0]
        self.assertEqual((accepted['state'], accepted['kind']), ('Accepted', 'delivery'))
        delivery = accepted['delivery']
        self.assertEqual(delivery['taskKey'], ref['taskKey'])
        self.assertEqual(delivery['attemptId'], 'attempt-1')
        self.assertEqual(delivery['worktreeId'], 'wt-attempt-1')
        self.assertEqual(delivery['reviewedHead'], 'c' * 40)

    def test_ledger_only_review_reject_returns_attempt(self):
        ref = self.ledger_review_ready(risk='low')
        item = self.call()['items'][0]
        rejected = self.call('review', id=item['id'], verdict='rejected')['items'][0]
        self.assertEqual(rejected['state'], 'Rejected')
        self.assertEqual(self.ledger_state(ref), 'Rejected')

    def test_ledger_only_review_blocked_by_foreign_scheduler_row(self):
        self.ledger_review_ready(risk='low')
        # A scheduler row for a different attempt on the same task, even at the
        # same state, must not lend its pairing to the ledger-only attempt.
        self.scheduler_reserve('attempt-2', 123)
        self.store.start('attempt-2')
        self.store.settle('attempt-2', 'Running', evidence={
            'delivery': lifecycle.DELIVERY_STARTED,
            'identity': {'status': 'verified', 'poolId': 'pool'}})
        self.store.settle('attempt-2', 'Validating', evidence={
            'changeSha': 'c' * 40, 'developmentCompleted': True})
        self.store.settle('attempt-2', 'ReadyForReview', evidence={
            'verificationPassed': True, 'changeSha': 'c' * 40,
            'verificationSha': 'c' * 40})
        item = self.call()['items'][0]
        self.assertEqual(item['kind'], 'notification')

    def test_ledger_only_review_blocked_by_state_mismatch(self):
        self.ledger_review_ready(risk='low')
        self.scheduler_reserve('attempt-2', 123)
        item = self.call()['items'][0]
        self.assertEqual((item['kind'], item['reason']), ('notification', 'state_mismatch'))

    def test_ledger_only_needs_decision_stays_notification(self):
        self.ledger_attempt('attempt-1', state='Running')
        self.pending()
        item = self.call()['items'][0]
        self.assertEqual((item['state'], item['kind']), ('NeedsDecision', 'notification'))

    def test_snapshot_exposes_tick_activity_and_sanitizes_paths(self):
        self.paired()
        self.store.record_tick_event({
            'action': 'paused',
            'reason': 'pool_cooldown',
            'at': self.at + 10,
            'plan': {'status': 'blocked', 'launchable': 0,
                     'recommended': {'issue': 365, 'poolId': 'pool-a'}},
            'stop': {'scope': 'pool', 'target': 'pool-a',
                     'code': 'pool_cooldown', 'reason': 'cooldown'},
            'settled': [{'attemptId': 'attempt-1', 'state': 'Running'}],
        }, mode='execute')
        self.store.record_tick_event({
            'action': 'reconciled',
            'reason': 'reconcile_only',
            'at': self.at + 20,
        }, mode='reconcile-only', reconciliation=[{'attemptId': 'attempt-1', 'error': None}])

        view = self.call()
        ticks = view['ticks']
        self.assertGreaterEqual(len(ticks), 2)
        newest, second = ticks[0], ticks[1]
        self.assertEqual((newest['mode'], newest['action'], newest['reason']),
                         ('reconcile-only', 'reconciled', 'reconcile_only'))
        self.assertEqual(newest['reconcileSummary'], '1 reconciled')
        self.assertEqual((second['mode'], second['action'], second['reason']),
                         ('execute', 'paused', 'pool_cooldown'))
        self.assertEqual(second['issue'], 365)
        self.assertEqual(second['poolId'], 'pool-a')
        self.assertEqual(second['reconcileSummary'], '1 settled')
        self.assertNotIn('stateDir', second['detail'])

    def test_snapshot_reports_candidate_supply_from_the_latest_plan(self):
        path = self.root / 'snapshot-001.json'
        for document in (None, {'snapshot': {'at': self.at}}, {'plan': []}):
            with self.subTest(document=document):
                if document is not None:
                    path.write_text(json.dumps(document))
                self.assertIsNone(self.call()['runs'][0].get('candidateSupply'))

        issues = [issue(number, body='Missing criteria') for number in range(1, 6)]
        issues.append(issue(6, dependencies=[99]))
        data = snapshot(issues=issues, pullRequests=[
            {'number': 20, 'linkedIssues': [1], 'state': 'open'},
            {'number': 21, 'linkedIssues': [1], 'state': 'open'},
        ])
        plan = planner.build_plan(data)
        path.write_text(json.dumps({'snapshot': data, 'plan': plan}))

        supply = self.call()['runs'][0]['candidateSupply']
        self.assertEqual(
            {key: supply[key] for key in ('planAt', 'authorized', 'launchable', 'waiting', 'excluded')},
            dict(planAt=self.at, authorized=6, launchable=0, waiting=1, excluded=5))
        acceptance, dependency, pull_request = supply['reasons']
        self.assertEqual((acceptance['code'], acceptance['count']), ('acceptance_missing', 5))
        self.assertEqual(acceptance['issues'],
                         [{'issue': row['number'], 'title': row['title'], 'url': row['url']}
                          for row in issues[:3]])
        self.assertEqual((dependency['code'], dependency['count'], dependency['issues'][0]['issue']),
                         ('dependency_unverified', 1, 6))
        self.assertEqual((pull_request['code'], pull_request['count'],
                          pull_request['issues'][0]['issue']), ('existing_pull_request', 1, 1))

    def test_pool_stops_only_pause_the_run_when_no_observed_pool_is_available(self):
        data = snapshot()
        pools = data['quotaDecision']['poolSnapshots']
        pools['pool']['admission'] = {'status': 'held', 'reason': 'manual_activity'}
        (self.root / 'snapshot-001.json').write_text(json.dumps({'snapshot': data}))
        for scope, target, code, paused, available in (
                ('pool', 'pool', 'pool_held', False, 1),
                ('pool', 'pool', 'pool_cooldown', False, 1),
                ('repo', 'id:unrelated', 'user_pause', False, 1),
                ('path', '/test/path', 'config_mismatch', False, 1),
                ('pool', 'pool2', 'pool_held', True, 0),
        ):
            with self.subTest(scope=scope, target=target, code=code):
                self.store.pause(scope=scope, target=target, code=code, reason=code)
                view = self.call()
                self.assertIs(view['runs'][0]['paused'], paused)
                self.assertEqual(view['runs'][0]['availablePoolCount'], available)
                if scope == 'pool':
                    self.assertTrue(any(stop['target'] == target for stop in view['stops']))
                    pool_events = [event for event in view['ticks'] if event['poolId'] == target]
                    self.assertTrue(pool_events)
                    self.assertEqual({event['action'] for event in pool_events}, {'event'})

    def test_project_wide_stops_pause_even_with_an_admitted_pool(self):
        (self.root / 'snapshot-001.json').write_text(json.dumps({'snapshot': snapshot()}))
        for scope, target in (('global', ''), ('repo', self.auth['repo']), ('user', 'operator')):
            with self.subTest(scope=scope):
                self.store.pause(scope=scope, target=target, code='user_pause', reason='test stop')
                self.assertTrue(self.call()['runs'][0]['paused'])
                self.store.resume(scope=scope, target=target, actor='operator', reason='test resume',
                                  recovery_basis='verified', recheck=lambda: True)

    def test_no_candidate_tick_reports_its_own_filter_reasons(self):
        data = snapshot(issues=[issue(12, body='Missing criteria')])
        result = self.store.tick(data, runtime_id=self.auth['runtimeId'],
                                 launch=lambda _: self.fail('attempted launch'))
        self.assertEqual(result['reason'], 'no_candidate')
        event = next(event for event in self.call()['ticks'] if event['kind'] == 'tick')
        self.assertEqual([(group['code'], group['count'])
                          for group in event['candidateSupply']['reasons']],
                         [('acceptance_missing', 1)])

    def test_tick_log_tail_uses_only_trusted_path_and_sanitizes_json(self):
        # Unconfigured returns configured=False even if request tries to inject a path.
        unconfigured = center.execute(
            [self.root], {'action': 'tick-log', 'path': '/etc/passwd'}, now=lambda: self.at)
        self.assertFalse(unconfigured['configured'])
        self.assertEqual(unconfigured['entries'], [])

        log_file = self.root / 'tick.log'
        log_file.write_text('\n'.join([
            'plain line 1',
            json.dumps({'mode': 'execute', 'result': {'action': 'no_launch', 'reason': 'no_candidate'},
                        'snapshotPath': '/secret/state/snapshot-1.json'}),
            json.dumps({'mode': 'execute', 'result': {'action': 'paused', 'reason': 'pool_cooldown'}}),
        ]) + '\n')

        tailed = center.execute(
            [self.root], {'action': 'tick-log', 'lines': 2},
            now=lambda: self.at, tick_log_path=str(log_file))
        self.assertTrue(tailed['configured'])
        self.assertTrue(tailed['available'])
        self.assertTrue(tailed['truncated'])
        self.assertEqual(len(tailed['entries']), 2)
        self.assertEqual(tailed['entries'][0]['parsed']['result']['action'], 'no_launch')
        self.assertNotIn('snapshotPath', tailed['entries'][0]['parsed'])
        self.assertEqual(tailed['entries'][1]['parsed']['result']['reason'], 'pool_cooldown')

        # Symlink tick log is refused.
        link = self.root / 'tick-link.log'
        os.symlink(log_file, link)
        refused = center.execute(
            [self.root], {'action': 'tick-log'},
            now=lambda: self.at, tick_log_path=str(link))
        self.assertEqual(refused['error'], 'tick_log_symlink_refused')
        self.assertFalse(refused['available'])

    def test_resume_pool_requires_confirmation_and_admitted_snapshot(self):
        self.paired()
        self.store.pause(scope='pool', target='pool-a', code='pool_cooldown',
                         reason='cooldown active', at=self.at)

        # Without a snapshot showing pool-a admitted, stop is marked not admitted and resume fails.
        view = self.call()
        stop = next(s for s in view['stops'] if s['target'] == 'pool-a')
        self.assertIs(stop['poolAdmitted'], False)
        with self.assertRaisesRegex(ops.OpsError, 'confirmation_required'):
            self.call('resume-pool', repo=stop['repo'], poolId='pool-a',
                      reason='recovered', confirmed=False)
        with self.assertRaisesRegex(ops.OpsError, 'pool_not_admitted'):
            self.call('resume-pool', repo=stop['repo'], poolId='pool-a',
                      reason='recovered', confirmed=True)

        # Stale admitted snapshot is still refused.
        snap_path = self.root / 'snapshot-001.json'
        snap_path.write_text(json.dumps({
            'snapshot': {
                'at': self.at,
                'quotaDecision': {
                    'poolSnapshots': {
                        'pool-a': {'poolId': 'pool-a', 'observedAt': self.at,
                                   'isStale': True, 'admission': {'status': 'admitted'}},
                    },
                },
            },
        }))
        with self.assertRaisesRegex(ops.OpsError, 'pool_not_admitted'):
            self.call('resume-pool', repo=stop['repo'], poolId='pool-a',
                      reason='recovered', confirmed=True)

        # Fresh admitted snapshot unlocks controlled resume via collect_facts + ops.resume.
        snap_path.write_text(json.dumps({
            'snapshot': {
                'at': self.at,
                'quotaDecision': {
                    'poolSnapshots': {
                        'pool-a': {'poolId': 'pool-a', 'observedAt': self.at,
                                   'isStale': False, 'admission': {'status': 'admitted'}},
                    },
                },
            },
        }))
        ready_view = self.call()
        ready_stop = next(s for s in ready_view['stops'] if s['target'] == 'pool-a')
        self.assertIs(ready_stop['poolAdmitted'], True)
        self.assertEqual(ready_stop['poolObservedAt'], self.at)

        resumed_view = self.call('resume-pool', repo=stop['repo'], poolId='pool-a',
                                 reason='pool quota recovered', confirmed=True)
        self.assertEqual([s for s in resumed_view['stops'] if s['target'] == 'pool-a'], [])
        self.assertTrue(any(ev['action'] == 'resumed' and ev['poolId'] == 'pool-a'
                            for ev in resumed_view['ticks']))

    def test_resume_global_requires_confirmation_and_active_global_stop(self):
        auth = self.store.authorization()
        repo = auth['repo']
        with self.assertRaisesRegex(ops.OpsError, 'confirmation_required'):
            self.call('resume-global', repo=repo, reason='hold cleared', confirmed=False)
        with self.assertRaisesRegex(ops.OpsError, 'no_active_stop'):
            self.call('resume-global', repo=repo, reason='hold cleared', confirmed=True)

        self.store.pause(scope='global', code='user_pause',
                         reason='operator hold', at=self.at)
        view = self.call()
        stop = next(s for s in view['stops'] if s['scope'] == 'global')
        self.assertIs(stop['resumable'], True)

        resumed = self.call('resume-global', repo=repo, reason='hold cleared',
                            confirmed=True)
        self.assertFalse(any(s['scope'] == 'global' for s in resumed['stops']))
        self.assertTrue(any(ev['action'] == 'resumed' for ev in resumed['ticks']))

    def test_resume_global_resumable_flag_and_refusals(self):
        auth = self.store.authorization()
        repo = auth['repo']
        # Codes with a dedicated recovery path or self-clearing transients
        # never offer Resume; other global codes do.
        self.store.pause(scope='global', target='a', code='authorization_expired',
                         reason='expired', at=self.at)
        self.store.pause(scope='global', target='b', code='config_mismatch',
                         reason='runtime differs from authorization', at=self.at)
        self.store.pause(scope='global', target='c', code='snapshot_expired',
                         reason='snapshot_expired', at=self.at)
        self.store.pause(scope='global', target='d', code='human_backlog',
                         reason='backlog high', at=self.at)
        view = self.call()
        stops = {s['target']: s for s in view['stops'] if s['scope'] == 'global'}
        for target in ('a', 'b', 'c'):
            self.assertNotIn('resumable', stops[target])
        self.assertIs(stops['d']['resumable'], True)
        # Other active global stops suppress the runtime-mismatch rebind hint.
        self.assertNotIn('rebindable', stops['b'])

        with self.assertRaisesRegex(ops.OpsError, 'stop_not_resumable'):
            self.call('resume-global', repo=repo, target='a',
                      reason='retry', confirmed=True)
        with self.assertRaisesRegex(ops.OpsError, 'no_active_stop'):
            self.call('resume-global', repo=repo, target='missing',
                      reason='retry', confirmed=True)

        # A targeted global stop resumes only its own (scope, target) row.
        resumed = self.call('resume-global', repo=repo, target='d',
                            reason='backlog drained', confirmed=True)
        remaining = {s['target'] for s in resumed['stops'] if s['scope'] == 'global'}
        self.assertEqual(remaining, {'a', 'b', 'c'})

        # Without an active authorization the repo may still resolve through
        # the goals tag, but resume is refused before touching any stop.
        goals_module.save(self.root, [], repo=repo, at=self.at)
        self.store.revoke_authorization(actor='operator', reason='done', at=self.at)
        with self.assertRaisesRegex(ops.OpsError, 'authorization_not_active'):
            self.call('resume-global', repo=repo, target='b',
                      reason='retry', confirmed=True)

    def test_resume_global_refuses_ambiguous_state_dirs_and_replaced_stop(self):
        other = OpsCase()
        other.setUp()
        self.addCleanup(other.doCleanups)
        repo = self.store.authorization()['repo']
        self.store.pause(scope='global', target='t', code='user_pause',
                         reason='operator hold', at=self.at)
        other.store.pause(scope='global', target='t', code='user_pause',
                          reason='operator hold', at=self.at)
        # Two state dirs claiming one repo must never pick by order: the
        # snapshot shows both stops, so a resume could clear the other dir's.
        with self.assertRaisesRegex(ops.OpsError, 'resume_global_ambiguous'):
            center.execute(
                [self.root, other.root],
                {'action': 'resume-global', 'repo': repo, 'reason': 'cleared',
                 'confirmed': True},
                now=lambda: self.at)
        self.assertTrue(self.store.active_stops())
        self.assertTrue(other.store.active_stops())

        # A stop replaced between the eligibility read and the scheduler
        # transaction (a new code with its own recovery path) is not cleared.
        original = self.store.active_stops()[0]
        real_collect = ops.collect_facts

        def replace_before_facts(root, **kwargs):
            self.store.resume(scope='global', target='t', actor='operator',
                              reason='raced', recovery_basis='fresh',
                              recheck=lambda: True, at=self.at)
            self.store.pause(scope='global', target='t', code='config_mismatch',
                             reason=scheduler.RUNTIME_MISMATCH_STOP_REASON,
                             at=self.at)
            return real_collect(root, **kwargs)

        with patch.object(ops, 'collect_facts', replace_before_facts):
            with self.assertRaisesRegex(scheduler.SchedulerError, 'resume_stop_changed'):
                self.call('resume-global', repo=repo, target='t',
                          reason='cleared', confirmed=True)
        self.assertEqual([s['code'] for s in self.store.active_stops()],
                         ['config_mismatch'])
        self.assertNotEqual(self.store.active_stops()[0]['stopId'],
                            original['stopId'])

    def test_rebind_runtime_requires_confirmation_trusted_inputs_and_active_stop(self):
        auth = self.store.authorization()
        # Without an active runtime-mismatch stop, rebind-runtime is refused.
        with self.assertRaisesRegex(ops.OpsError, 'runtime_mismatch_stop_not_active'):
            center.execute(
                [self.root],
                {'action': 'rebind-runtime', 'repo': auth['repo'],
                 'reason': 'restarted', 'confirmed': True},
                now=lambda: self.at,
                runtime_id='runtime-new',
                expected_provider_identity=auth['providerIdentity'],
            )

        self.store.pause(scope='global', code='config_mismatch',
                         reason='runtime differs from authorization', at=self.at)
        view = self.call()
        stop = next(s for s in view['stops'] if s['code'] == 'config_mismatch')
        self.assertIs(stop['rebindable'], True)

        # Renderer cannot omit confirmation or inject runtimeId into request JSON.
        with self.assertRaisesRegex(ops.OpsError, 'confirmation_required'):
            center.execute(
                [self.root],
                {'action': 'rebind-runtime', 'repo': auth['repo'],
                 'reason': 'restarted', 'confirmed': False},
                now=lambda: self.at,
                runtime_id='runtime-new',
                expected_provider_identity=auth['providerIdentity'],
            )
        for untrusted in (
            {'runtimeId': 'forged'},
            {'runtime_id': 'forged'},
            {'expectedProviderIdentity': auth['providerIdentity']},
            {'expected_provider_identity': auth['providerIdentity']},
        ):
            with self.assertRaisesRegex(ops.OpsError, 'untrusted_rebind_input'):
                center.execute(
                    [self.root],
                    {'action': 'rebind-runtime', 'repo': auth['repo'],
                     'reason': 'restarted', 'confirmed': True, **untrusted},
                    now=lambda: self.at,
                    runtime_id='runtime-new',
                    expected_provider_identity=auth['providerIdentity'],
                )
        with self.assertRaisesRegex(ops.OpsError, 'runtime_identity_required'):
            center.execute(
                [self.root],
                {'action': 'rebind-runtime', 'repo': auth['repo'],
                 'reason': 'restarted', 'confirmed': True},
                now=lambda: self.at,
                runtime_id=None,
                expected_provider_identity=auth['providerIdentity'],
            )

        rebound_view = center.execute(
            [self.root],
            {'action': 'rebind-runtime', 'repo': auth['repo'],
             'reason': 'orca restarted', 'confirmed': True},
            now=lambda: self.at + 100,
            runtime_id='runtime-new',
            expected_provider_identity=auth['providerIdentity'],
        )
        self.assertEqual(rebound_view['stops'], [])
        self.assertEqual(self.store.authorization()['runtimeId'], 'runtime-new')
        self.assertTrue(any(
            ev['action'] == 'resumed' and ev['reason'] == 'runtime_rebound'
            for ev in rebound_view['ticks']
        ))

    def test_snapshot_omits_rebindable_when_another_global_stop_is_active(self):
        self.store.pause(scope='global', code='config_mismatch',
                         reason='runtime differs from authorization', at=self.at)
        self.store.pause(scope='global', target='operator', code='user_pause',
                         reason='manual hold', at=self.at + 10)
        view = self.call()
        mismatch = next(s for s in view['stops'] if s['code'] == 'config_mismatch')
        self.assertNotIn('rebindable', mismatch)

    def test_decision_records_distinguish_plan_recommendation_skip_and_actual_launch(self):
        plan_snapshot = {
            'snapshot': {'at': self.at - 20},
            'plan': {
                'status': 'ready',
                'at': self.at - 20,
                'planDigest': 'digest-plan-1',
                'recommended': {
                    'issue': 101,
                    'title': 'Fix quota routing',
                    'agent': 'codex',
                    'poolId': 'pool-a',
                    'reason': 'highest_priority_fifo_with_admitted_agent',
                },
                'items': [
                    {'issue': 101, 'title': 'Fix quota routing', 'state': 'eligible', 'reasons': []},
                    {
                        'issue': 102,
                        'title': 'Blocked by label',
                        'state': 'excluded',
                        'reasons': [{'code': 'excluded_label', 'detail': 'wontfix'}],
                    },
                    {
                        'issue': 103,
                        'title': 'Assigned human task',
                        'state': 'waiting',
                        'reasons': [{'code': 'assigned_to_human', 'detail': ['alice']}],
                    },
                ],
                'duplicates': [
                    {'issue': 104, 'title': 'Dup issue', 'duplicateOf': 101, 'reason': 'duplicate_candidate'},
                ],
            },
        }
        (self.root / 'snapshot-plan1.json').write_text(json.dumps(plan_snapshot))
        self.store.record_tick_event(
            {
                'action': 'launched',
                'reason': 'launched',
                'plan': {'status': 'ready', 'recommended': {'issue': 101, 'poolId': 'pool-a'}},
                'at': self.at,
            },
            mode='execute',
        )

        view = self.call()
        records = view['decisionRecords']
        plan_rec = next(r for r in records if r['source'] == 'plan' and r['issue'] == 101)
        self.assertEqual(plan_rec['action'], 'plan_recommended')
        self.assertEqual(plan_rec['reasonCode'], 'highest_priority_fifo_with_admitted_agent')
        self.assertEqual(plan_rec['evidenceRef']['kind'], 'plan')
        self.assertEqual(plan_rec['evidenceRef']['snapshotName'], 'snapshot-plan1.json')
        self.assertNotIn(str(self.root), json.dumps(plan_rec))

        skipped = next(r for r in records if r['source'] == 'plan' and r['issue'] == 102)
        self.assertEqual(skipped['action'], 'skipped')
        self.assertEqual(skipped['reasonCode'], 'excluded_label')

        waiting = next(r for r in records if r['source'] == 'plan' and r['issue'] == 103)
        self.assertEqual(waiting['action'], 'waiting')
        self.assertEqual(waiting['reasonCode'], 'assigned_to_human')

        dup = next(r for r in records if r['source'] == 'plan' and r['issue'] == 104)
        self.assertEqual(dup['action'], 'skipped')
        self.assertEqual(dup['reasonCode'], 'duplicate_candidate')

        launched = next(r for r in records if r['source'] == 'scheduler' and r['issue'] == 101)
        self.assertEqual(launched['action'], 'launched')
        self.assertEqual(launched['evidenceRef']['kind'], 'tick')

    def test_decision_records_summary_only_legacy_snapshot_reports_unknown_without_guessing(self):
        legacy_snapshot = {
            'snapshot': {'at': self.at - 10},
            'plan': {
                'status': 'empty',
                'at': self.at - 10,
                'counts': {'authorized': 3, 'excluded': 2, 'waiting': 1, 'eligible': 0, 'launchable': 0},
            },
        }
        (self.root / 'snapshot-legacy.json').write_text(json.dumps(legacy_snapshot))
        view = self.call()
        plan_records = [r for r in view['decisionRecords'] if r['source'] == 'plan']
        self.assertEqual(len(plan_records), 1)
        self.assertEqual(plan_records[0]['action'], 'unknown')
        self.assertEqual(plan_records[0]['reasonCode'], 'summary_only_unknown')
        self.assertIsNone(plan_records[0]['issue'])

    def test_decision_records_are_bounded_and_ignore_symlink_snapshots(self):
        target = self.root / 'outside.json'
        target.write_text(json.dumps({
            'plan': {
                'status': 'ready',
                'at': self.at,
                'items': [{'issue': 999, 'title': 'Symlinked', 'state': 'excluded',
                           'reasons': [{'code': 'excluded_label'}]}],
            }
        }))
        (self.root / 'snapshot-symlink.json').symlink_to(target)
        many_items = [
            {'issue': i, 'title': 'Issue %d' % i, 'state': 'excluded',
             'reasons': [{'code': 'excluded_label'}]}
            for i in range(1, 160)
        ]
        (self.root / 'snapshot-many.json').write_text(json.dumps({
            'plan': {'status': 'empty', 'at': self.at - 5, 'items': many_items},
        }))
        view = self.call()
        self.assertLessEqual(len(view['decisionRecords']), center.DEFAULT_DECISION_RECORDS_LIMIT)
        self.assertFalse(any(r['issue'] == 999 for r in view['decisionRecords']))
    def renew(self, roots=None, _runtime_id='runtime-new', **request):
        return center.execute(
            roots if roots is not None else [self.root],
            dict(request, action='renew-authorization'),
            now=lambda: self.at, runtime_id=_runtime_id)

    def test_renew_authorization_exhausted_preserves_boundary_and_syncs_host_file(self):
        # A bounded grant that one reservation exhausts while still unexpired.
        self.store.revoke_authorization(self.auth['authId'], actor='operator',
                                        reason='test reset', at=self.at)
        scope = {'requiredWindows': [30], 'reservePercent': 10,
                 'localBudgetBuffer': 5, 'buffers': {'30': 2}}
        budget = {'dailyTokens': 500}
        self.auth = self.store.authorize(
            repo='id:repo-test', runtime_id='runtime-test',
            deadline_at=NOW + 6 * HOUR, provider_identity=self.identity,
            max_starts=1, launch_mode='single', write_scope='worktree',
            budget=budget, scope=scope, at=self.at)
        self.scheduler_reserve('attempt-x', 124)
        self.assertEqual(self.store.authorization()['startsUsed'], 1)

        auth_file = self.root / 'plan-authorization.json'
        auth_file.write_text(json.dumps({
            'repo': 'id:repo-test', 'query': 'is:open',
            'providerIdentity': self.identity, 'expiresAt': NOW + 3 * HOUR}))
        host = self.root / 'auto-evolve-host.json'
        host.write_text(json.dumps({
            'schemaVersion': 1, 'stateDir': str(self.root),
            'authorizationFile': str(auth_file)}))

        view = center.execute(
            [self.root],
            {'action': 'renew-authorization', 'repo': 'id:repo-test',
             'durationHours': 6, 'confirmed': True},
            now=lambda: self.at, runtime_id='runtime-new',
            host_config_path=str(host))

        renewed = self.store.latest_authorization()
        self.assertEqual(renewed['status'], 'active')
        self.assertEqual(renewed['authId'] != self.auth['authId'], True)
        self.assertEqual(renewed['runtimeId'], 'runtime-new')
        self.assertEqual(renewed['startsUsed'], 0)
        self.assertEqual(renewed['maxStarts'], 1)
        self.assertEqual(renewed['deadlineAt'], self.at + 6 * HOUR)
        self.assertEqual(renewed['providerIdentity'], self.auth['providerIdentity'])
        self.assertEqual(renewed['launchMode'], 'single')
        self.assertEqual(renewed['writeScope'], 'worktree')
        self.assertEqual(renewed['budget'], budget)
        self.assertEqual(renewed['scope'], scope)

        connection = sqlite3.connect(str(self.root / scheduler.STORE_RELATIVE))
        try:
            old_status = connection.execute(
                'SELECT status FROM authorizations WHERE auth_id = ?',
                (self.auth['authId'],)).fetchone()[0]
        finally:
            connection.close()
        self.assertEqual(old_status, 'superseded')
        kinds = [event['kind'] for event in self.store.events()]
        self.assertIn('authorization_superseded', kinds)
        self.assertIn('authorized', kinds)

        document = json.loads(auth_file.read_text())
        self.assertEqual(document['expiresAt'], self.at + 6 * HOUR)
        self.assertEqual(view['runs'][0]['deadlineAt'], self.at + 6 * HOUR)
        self.assertEqual(view['runs'][0]['startsUsed'], 0)

    def test_renew_authorization_expired_resets_starts_and_bounds_duration(self):
        self.at = NOW + 13 * HOUR
        self.assertEqual(self.store.authorization(), None)
        view = self.renew(repo='id:repo-test', confirmed=True,
                          maxStarts=3, durationHours=4)
        renewed = self.store.latest_authorization()
        self.assertEqual(renewed['status'], 'active')
        self.assertEqual(renewed['runtimeId'], 'runtime-new')
        self.assertEqual(renewed['startsUsed'], 0)
        self.assertEqual(renewed['maxStarts'], 3)
        self.assertEqual(renewed['deadlineAt'], self.at + 4 * HOUR)
        self.assertEqual(view['runs'][0]['deadlineAt'], self.at + 4 * HOUR)

    def test_renew_authorization_next_renewal_inherits_explicit_max_starts(self):
        self.at = NOW + 13 * HOUR
        self.renew(repo='id:repo-test', confirmed=True,
                   maxStarts=4, durationHours=4)
        renewed = self.store.latest_authorization()
        self.assertEqual(renewed['maxStarts'], 4)

        self.at += 5 * HOUR
        self.renew(repo='id:repo-test', confirmed=True, durationHours=2)
        followed = self.store.latest_authorization()
        self.assertEqual(followed['status'], 'active')
        self.assertNotEqual(followed['authId'], renewed['authId'])
        self.assertEqual(followed['maxStarts'], 4)
        self.assertEqual(followed['deadlineAt'], self.at + 2 * HOUR)

    def test_renew_authorization_fail_closed(self):
        repo = 'id:repo-test'
        base = {'repo': repo, 'confirmed': True}
        # A healthy active authorization is not renewable.
        with self.assertRaisesRegex(ops.OpsError, 'authorization_not_renewable'):
            self.renew(**base)
        with self.assertRaisesRegex(ops.OpsError, 'confirmation_required'):
            self.renew(repo=repo, confirmed=False)
        for key in ('runtimeId', 'runtime_id', 'authorizationFile',
                    'authorization_file', 'hostConfig', 'host_config',
                    'stateDir', 'state_dir'):
            with self.assertRaisesRegex(ops.OpsError, 'untrusted_renew_input'):
                self.renew(**{**base, key: 'forged'})
        with self.assertRaisesRegex(ops.OpsError, 'runtime_identity_required'):
            self.renew(_runtime_id=None, **base)
        with self.assertRaisesRegex(ops.OpsError, 'explicit_repo_id_required'):
            self.renew(**{**base, 'repo': 'repo-test'})
        with self.assertRaisesRegex(ops.OpsError, 'project_not_found'):
            self.renew(**{**base, 'repo': 'id:missing'})
        for bad in (0, 6, 'x', True):
            with self.assertRaisesRegex(ops.OpsError, 'authorization_max_starts_invalid'):
                self.renew(maxStarts=bad, **base)
        for bad in (0, 13, 1.5, 'x'):
            with self.assertRaisesRegex(ops.OpsError, 'authorization_duration_invalid'):
                self.renew(durationHours=bad, **base)
        # Every refusal above must leave the original authorization untouched.
        self.assertEqual(self.store.authorization()['authId'], self.auth['authId'])

    def test_renew_authorization_never_revives_revoked_or_older_rows(self):
        self.store.revoke_authorization(self.auth['authId'], actor='operator',
                                        reason='operator revoke', at=self.at)
        with self.assertRaisesRegex(ops.OpsError, 'authorization_not_renewable'):
            self.renew(repo='id:repo-test', confirmed=True)
        # A newer authorization for another repo makes the older same-repo
        # row unreachable: it is history, not a renewal candidate.
        self.store.authorize(repo='id:repo-other', runtime_id='runtime-test',
                             deadline_at=NOW + HOUR,
                             provider_identity=self.identity, at=self.at)
        with self.assertRaisesRegex(ops.OpsError, 'project_not_found'):
            self.renew(repo='id:repo-test', confirmed=True)
        renewed = self.store.latest_authorization()
        self.assertEqual(renewed['repo'], 'id:repo-other')

    def test_renew_authorization_rejects_ambiguous_state_dirs(self):
        other = OpsCase()
        other.setUp()
        self.addCleanup(other.doCleanups)
        roots = [self.root, other.root]
        with self.assertRaisesRegex(ops.OpsError, 'authorization_renewal_ambiguous'):
            self.renew(roots=roots, repo='id:repo-test', confirmed=True)
        self.assertEqual(self.store.authorization()['authId'], self.auth['authId'])

    def test_renew_authorization_rolls_back_when_host_file_write_fails(self):
        self.store.revoke_authorization(self.auth['authId'], actor='operator',
                                        reason='test reset', at=self.at)
        self.auth = self.store.authorize(
            repo='id:repo-test', runtime_id='runtime-test',
            deadline_at=NOW + 6 * HOUR, provider_identity=self.identity,
            max_starts=1, launch_mode='single', write_scope='worktree',
            at=self.at)
        self.scheduler_reserve('attempt-x', 124)
        self.assertEqual(self.store.authorization()['startsUsed'], 1)

        auth_file = self.root / 'plan-authorization.json'
        auth_file.write_text(json.dumps({
            'repo': 'id:repo-test', 'query': 'is:open',
            'providerIdentity': self.identity, 'expiresAt': NOW + 3 * HOUR}))
        host = self.root / 'auto-evolve-host.json'
        host.write_text(json.dumps({
            'schemaVersion': 1, 'stateDir': str(self.root),
            'authorizationFile': str(auth_file)}))
        before = auth_file.read_text()
        events_before = len(self.store.events())

        with patch.object(live_config, 'write_document_atomic',
                          side_effect=OSError('disk full')):
            with self.assertRaisesRegex(ops.OpsError, 'host_config_write_failed'):
                center.execute(
                    [self.root],
                    {'action': 'renew-authorization', 'repo': 'id:repo-test',
                     'confirmed': True},
                    now=lambda: self.at, runtime_id='runtime-new',
                    host_config_path=str(host))

        # The revoke/insert rolled back together with the failed host write.
        latest = self.store.latest_authorization()
        self.assertEqual(latest['authId'], self.auth['authId'])
        self.assertEqual(latest['status'], 'active')
        self.assertEqual(latest['startsUsed'], 1)
        self.assertEqual(auth_file.read_text(), before)
        self.assertEqual(len(self.store.events()), events_before)

    def test_takeover_requires_confirmation_and_settles_both_stores(self):
        self.paired()
        with self.assertRaisesRegex(ops.OpsError, 'confirmation_required'):
            self.call('takeover', repo='id:repo-test', attemptId='attempt-1',
                      process='unknown', reason='stuck')
        with self.assertRaisesRegex(ops.OpsError, 'takeover_process_invalid'):
            self.call('takeover', repo='id:repo-test', attemptId='attempt-1',
                      process='bogus', reason='stuck', confirmed=True)
        with self.assertRaisesRegex(ops.OpsError, 'attempt_not_found'):
            self.call('takeover', repo='id:repo-test', attemptId='missing',
                      process='unknown', reason='stuck', confirmed=True)
        with self.assertRaisesRegex(ops.OpsError, 'task_key_mismatch'):
            self.call('takeover', repo='id:repo-test', attemptId='attempt-1',
                      taskKey='wrong-task', process='unknown',
                      reason='stuck', confirmed=True)

        view = self.call('takeover', repo='id:repo-test', attemptId='attempt-1',
                         process='unknown', reason='reconcile stuck',
                         confirmed=True)
        self.assertEqual(self.scheduler_state('attempt-1'), 'ManualTakeover')
        # ManualTakeover is terminal: the slot is released and the held
        # attempt disappears from the health section; the unknown process
        # pauses the pool.
        project = view['health']['projects'][0]
        self.assertFalse(any(row['attemptId'] == 'attempt-1'
                             for row in project['running']))
        self.assertGreaterEqual(project['heldSlots'], 0)
        self.assertTrue(any(stop['scope'] == 'pool' for stop in view['stops']))

        # Repeating the takeover is a duplicate, never a second release.
        again = self.call('takeover', repo='id:repo-test', attemptId='attempt-1',
                          process='unknown', reason='reconcile stuck',
                          confirmed=True)
        self.assertEqual(again['health']['projects'][0]['running'], [])

    def test_snapshot_health_reports_vitals_and_launch_agents(self):
        self.paired()
        self.store.record_tick_event({
            'action': 'no_launch', 'reason': 'concurrency_full',
            'at': self.at + 10}, mode='execute')
        launch_file = self.root / 'launch.json'
        launch_file.write_text(json.dumps({
            'allowedAgents': ['devin', 'codex', '*'],
            'startupAgent': 'devin', 'privatePath': '/secret/never-shown'}))

        view = center.execute(
            [self.root], {'action': 'snapshot'},
            now=lambda: self.at, runtime_id='runtime-test',
            launch_file_path=str(launch_file))
        project = view['health']['projects'][0]
        self.assertEqual(project['repo'], 'id:repo-test')
        self.assertTrue(project['schedulerPresent'])
        self.assertEqual(project['lastTickAction'], 'no_launch')
        self.assertEqual(project['lastTickReason'], 'concurrency_full')
        self.assertGreaterEqual(project['heldSlots'], 1)
        self.assertEqual(project['runtimeAligned'], True)
        self.assertEqual([row['attemptId'] for row in project['running']],
                         ['attempt-1'])
        self.assertEqual(project['reconcileErrors'], [])
        self.assertIsNotNone(project['worktrees'])
        launch = view['health']['launch']
        self.assertTrue(launch['configured'])
        self.assertEqual(launch['allowedAgents'], ['devin', 'codex'])
        self.assertEqual(launch['startupAgent'], 'devin')
        self.assertNotIn('privatePath', json.dumps(launch))

        # A mismatched trusted runtime id flips the alignment flag.
        mismatched = center.execute(
            [self.root], {'action': 'snapshot'},
            now=lambda: self.at, runtime_id='runtime-other')
        self.assertEqual(mismatched['health']['projects'][0]['runtimeAligned'],
                         False)

    def test_reconcile_streaks_stop_at_resolution_and_only_cover_held_slots(self):
        self.paired()
        self.store.record_tick_event({
            'action': 'reconciled', 'reason': 'reconcile_only',
            'at': self.at + 20}, mode='execute', reconciliation=[
                {'attemptId': 'attempt-1', 'error': 'runtime_identity_mismatch'}])
        self.store.record_tick_event({
            'action': 'reconciled', 'reason': 'reconcile_only',
            'at': self.at + 10}, mode='execute', reconciliation=[
                {'attemptId': 'attempt-1', 'error': None}])
        view = center.execute([self.root], {'action': 'snapshot'},
                              now=lambda: self.at + 30)
        # Newest tick still errors, older success does not erase it.
        project = view['health']['projects'][0]
        self.assertEqual([row['attemptId'] for row in project['reconcileErrors']],
                         ['attempt-1'])

        # Resolved attempt: a newer tick without error clears the blocker.
        self.store.record_tick_event({
            'action': 'reconciled', 'reason': 'reconcile_only',
            'at': self.at + 40}, mode='execute', reconciliation=[
                {'attemptId': 'attempt-1', 'error': None}])
        view = center.execute([self.root], {'action': 'snapshot'},
                              now=lambda: self.at + 50)
        self.assertEqual(view['health']['projects'][0]['reconcileErrors'], [])

        # Settled attempt is never reported as an actionable blocker.
        ops.takeover(self.root, 'attempt-1', process='unknown',
                     reason='stuck', at=self.at + 60)
        self.store.record_tick_event({
            'action': 'reconciled', 'reason': 'reconcile_only',
            'at': self.at + 70}, mode='execute', reconciliation=[
                {'attemptId': 'attempt-1', 'error': 'runtime_identity_mismatch'}])
        view = center.execute([self.root], {'action': 'snapshot'},
                              now=lambda: self.at + 80)
        self.assertEqual(view['health']['projects'][0]['reconcileErrors'], [])

    def test_blocked_reconcile_item_offers_reverify_only_from_host_evidence(self):
        # Issue #857: the controlled exit is offered from the host's own
        # recorded reconcile observation, never from the operator's claim.
        ref = self.paired()
        for to, reason in (('Unconfirmed', 'formal_turn_unconfirmed'),
                           ('Reconciling', 'reconcile_started'),
                           ('Blocked', 'reconcile_blocked')):
            lifecycle.transition(self.root, ref, to, reason=reason)
            self.store.settle('attempt-1', to, reason=reason)
        item = next(row for row in self.call()['items'] if row['taskKey'])
        self.assertEqual(item['state'], 'Blocked')
        self.assertIn('terminal_status_unknown',
                      item['blockedReverify']['blockers'])
        self.assertFalse(item['blockedReverify']['eligible'])
        with self.assertRaises(ops.OpsError) as caught:
            self.call('task-reverify', id=item['id'])
        self.assertEqual(caught.exception.code, 'task_reverify_not_allowed')

        self.store.record_tick_event(
            {'action': 'reconciled', 'reason': 'reconcile_only',
             'at': self.at + 10}, mode='reconcile-only',
            reconciliation=[{'attemptId': 'attempt-1', 'error': None,
                             'terminal': {'handle': 'term-1', 'gone': True}}])
        item = next(row for row in self.call()['items'] if row['taskKey'])
        self.assertNotIn('terminal_status_unknown',
                         item['blockedReverify']['blockers'])
        # The remaining blocker is this fixture's absent worktree, and the
        # refusal reports exactly those blockers instead of a generic code.
        self.assertIn('worktree_unavailable', item['blockedReverify']['blockers'])
        with self.assertRaises(ops.OpsError) as caught:
            self.call('task-reverify', id=item['id'])
        self.assertEqual(caught.exception.code, 'task_reverify_not_allowed')
        self.assertEqual(caught.exception.detail,
                         item['blockedReverify']['blockers'])

        # With every blocker clear the same click routes to the task-level
        # operation and hands it the host observation the tick recorded.
        with patch.object(center.taskflow, 'blocked_reverify_blockers',
                          return_value=[]):
            item = next(row for row in self.call()['items'] if row['taskKey'])
            self.assertTrue(item['blockedReverify']['eligible'])
            with patch.object(ops, 'task_reverify') as reverify:
                self.call('task-reverify', id=item['id'])
        reverify.assert_called_once()
        self.assertEqual(reverify.call_args.kwargs['terminal'], {'gone': True})

    def test_item_without_attempts_emits_string_state_and_reason(self):
        # A ledger task recorded without any scheduler row or ledger attempt has
        # entry['state'] == None; the snapshot wire contract requires strings.
        entry = {
            'taskKey': 'task-no-attempt',
            'issue': 59,
            'repo': 'id:repo-test',
            'title': 'Task without attempts',
            'issueUrl': 'https://github.com/org/repo/issues/59',
            'providerIdentity': None,
            'state': None,
            'schedulerState': None,
            'ledgerState': None,
            'stateMismatch': False,
            'scheduler': None,
            'ledger': None,
            'occupancy': None,
            'attemptCount': {'scheduler': 0, 'ledger': 0},
        }
        item = center._item(self.root, entry, {}, 'rev-1', self.at)
        self.assertEqual(item['state'], '')
        self.assertEqual(item['reason'], '')
        self.assertEqual(item['kind'], 'notification')

    def test_decision_card_context_is_passed_through_when_present(self):
        self.paired()
        card = {
            'type': 'permission',
            'recommended': 'continue',
            'impact': 'Paused on permission prompt.',
            'consequence': 'Confirming returns to Running.',
            'evidence': 'terminal.agentStatus reported permission.',
            'rollback': 'Use takeover or cancel.',
            'reversibility': 'reversible',
            'comparison': {
                'continue': {'benefit': 'Resumes', 'cost': 'Approve first', 'risk': 'May re-prompt'},
                'keep_waiting': {'benefit': 'Stays paused', 'cost': 'Holds slot', 'risk': 'May expire'},
            },
            'context': {'worktreeId': 'repo-test::/wt', 'terminalHandle': 'term-42'},
        }
        ops.request_decision(
            self.root, 'attempt-1',
            question='Approve permission in terminal term-42?',
            options=['continue', 'keep_waiting'],
            valid_until=NOW + 1000, at=self.at, card=card)
        item = self.call()['items'][0]
        self.assertEqual(item['kind'], 'decision')
        self.assertEqual(item['decision']['type'], 'permission')
        self.assertEqual(item['decision']['context'],
                         {'worktreeId': 'repo-test::/wt', 'terminalHandle': 'term-42'})

    def test_decision_card_without_context_omits_context_field(self):
        self.paired()
        self.pending()
        item = self.call()['items'][0]
        self.assertEqual(item['kind'], 'decision')
        self.assertNotIn('context', item['decision'])

    def failed_retry_pair(self):
        ref = self.paired()
        self.store.settle('attempt-1', 'Failed', reason='development_failed')
        lifecycle.transition(self.root, ref, 'Failed',
                             reason='development_failed')
        return ref

    def retry_request(self, ref, **overrides):
        request = dict(repo='id:repo-test', taskKey=ref['taskKey'],
                       attemptId=ref['attemptId'], reason='operator approved',
                       confirmed=True)
        return self.call('authorize-retry', **{**request, **overrides})

    def retry_item(self, view, ref):
        return next(item for item in view['items']
                    if item.get('taskKey') == ref['taskKey'])

    def test_authorize_retry_gate_is_shown_then_approved_once(self):
        ref = self.failed_retry_pair()
        with self.assertRaisesRegex(ops.OpsError, 'confirmation_required'):
            self.retry_request(ref, confirmed=False)
        with self.assertRaisesRegex(ops.OpsError, 'retry_reason_required'):
            self.retry_request(ref, reason=' ')
        with self.assertRaisesRegex(ops.OpsError, 'untrusted_retry_input'):
            self.retry_request(ref, runtimeId='runtime-test')
        # The snapshot explains the first blocking condition before approval.
        item = self.retry_item(self.call(), ref)
        self.assertEqual(item['retry']['attemptId'], 'attempt-1')
        self.assertEqual(item['retry']['eligible'], False)
        self.assertEqual(item['retry']['authorized'], False)
        self.assertEqual(item['retry']['reason'], 'process_not_terminated')
        # Approval stays fail-closed until the isolation proofs are recorded.
        with self.assertRaisesRegex(ops.OpsError, 'process_not_terminated'):
            self.retry_request(ref)
        self.assertFalse(self.store.attempt('attempt-1')['allowAutoRetry'])
        self.store.record_retry_evidence('attempt-1',
            process={'state': 'exited', 'proof': 'handle closed'},
            workspace={'disposition': 'archived',
                       'proof': 'worktree.list isArchived'})
        # Eligible but still unapproved: the snapshot names the gate reason.
        item = self.retry_item(self.call(), ref)
        self.assertEqual((item['retry']['eligible'], item['retry']['reason']),
                         (True, 'retry_not_allowed'))
        view = self.retry_request(ref)
        item = self.retry_item(view, ref)
        self.assertEqual(item['retry']['eligible'], True)
        self.assertEqual(item['retry']['authorized'], True)
        self.assertIsNotNone(self.attempt(ref)['retryAuthorized'])
        # Re-approving the same displayed attempt is an idempotent duplicate;
        # a stale attempt binding is refused outright.
        view = self.retry_request(ref)
        self.assertEqual(self.retry_item(view, ref)['retry']['authorized'], True)
        with self.assertRaisesRegex(ops.OpsError, 'stale_attempt'):
            self.retry_request(ref, attemptId='attempt-other')

    def test_goals_direction_save_and_snapshot_do_not_bump_goals_version(self):
        import auto_evolve_goal_judge as goal_judge
        goals_module.save(self.root, [{
            'id': 'g1', 'title': 'Core', 'priority': 'P0',
            'match': {'labels': ['core'], 'keywords': []},
        }], at=self.at, repo='id:repo-test')
        goal_judge.save_cache(self.root, {
            'k': {'goalId': 'g1', 'reason': 'ok', 'goalsVersion': 1,
                  'repo': 'id:repo-test', 'judgedAt': self.at},
        })
        before_cache = goal_judge.cache_path(self.root).read_text(encoding='utf-8')

        view = self.call('goals-direction-save', repo='id:repo-test',
                         docPaths=['README.md#roadmap'],
                         summary='North star direction')
        self.assertEqual(goals_module.current(self.root)['version'], 1)
        self.assertEqual(goal_judge.cache_path(self.root).read_text(encoding='utf-8'),
                         before_cache)
        self.assertEqual(len(view['goalDirections']), 1)
        entry = view['goalDirections'][0]
        self.assertEqual(entry['repo'], 'id:repo-test')
        self.assertEqual(entry['docPaths'], ['README.md#roadmap'])
        self.assertEqual(entry['summary'], 'North star direction')
        self.assertNotIn(str(self.root), json.dumps(view['goalDirections']))

    def test_goals_proposal_decide_and_rollback_work_when_paused_and_expired(self):
        import auto_evolve_goals_planner as goals_planner
        goals_module.save(self.root, [{
            'id': 'g1', 'title': 'Core', 'priority': 'P0',
            'match': {'labels': ['core'], 'keywords': []},
        }], at=self.at, repo='id:repo-test')
        proposal = {
            'id': 'gp_test_001',
            'repo': 'id:repo-test',
            'status': 'pending',
            'baseVersion': 1,
            'targetVersion': 2,
            'createdAt': self.at,
            'trigger': {'reasons': ['manual'], 'unmatchedIssues': [10, 11, 12]},
            'summary': 'Add observability goal',
            'draftGoals': [
                {'id': 'g1', 'title': 'Core', 'priority': 'P0',
                 'match': {'labels': ['core'], 'keywords': []}},
                {'id': 'g2', 'title': 'Obs', 'priority': 'P1',
                 'match': {'labels': ['ops'], 'keywords': []}},
            ],
            'changes': {'keep': [{'id': 'g1'}], 'update': [], 'defer': [],
                        'add': [{'id': 'g2'}], 'archive': []},
            'proposedMatches': [],
            'expectedImpact': {'previewMode': 'virtual_proposed_matches',
                               'topItems': []},
        }
        goals_planner.save_proposal(self.root, proposal, repo='id:repo-test')

        # Pause project AND advance clock past authorization deadline (expired!).
        ops.pause(self.root, scope='global', reason='maintenance', at=self.at)
        self.at = self.at + 48 * HOUR

        snap = self.call('snapshot')
        self.assertEqual(len(snap['goalProposals']), 1)
        self.assertEqual(snap['goalProposals'][0]['pending']['id'], 'gp_test_001')
        self.assertNotIn(str(self.root), json.dumps(snap['goalProposals']))

        # Optimistic lock mismatch is refused via OpsError.
        with self.assertRaisesRegex(ops.OpsError, 'goals_version_conflict'):
            self.call('goals-proposal-decide', repo='id:repo-test',
                      proposalId='gp_test_001', baseVersion=99,
                      mode='authoritative')

        # Approve while paused & expired -> succeeds and appends v2.
        decided = self.call('goals-proposal-decide', repo='id:repo-test',
                            proposalId='gp_test_001', baseVersion=1,
                            mode='observe')
        self.assertIsNone(decided['goalProposals'][0]['pending'])
        self.assertEqual(goals_module.current(self.root)['version'], 2)
        self.assertFalse(goals_module.current(self.root)['authoritative'])

        # Rollback to v1 while paused & expired -> appends v3 + suppression.
        rolled = self.call('goals-rollback', repo='id:repo-test', targetVersion=1)
        self.assertEqual(goals_module.current(self.root)['version'], 3)
        self.assertEqual(goals_module.current(self.root)['updatedBy'],
                         'operator:rollback:v1')
        self.assertEqual(rolled['goalProposals'][0]['suppressed'][0]['goalsVersion'], 3)

    def test_goals_proposal_evaluate_is_nonblocking_and_projects_run_state(self):
        goals_module.save(self.root, [{
            'id': 'g1', 'title': 'Core', 'priority': 'P0',
            'match': {'labels': ['core'], 'keywords': []},
        }], at=self.at, repo='id:repo-test')
        with patch.object(center.goals_runner, 'request_evaluate',
                          return_value={'started': True, 'pid': 1234}) as spawn:
            view = self.call('goals-proposal-evaluate', repo='id:repo-test')
        spawn.assert_called_once()
        args, kwargs = spawn.call_args
        self.assertEqual(Path(args[0]), self.root.resolve())
        self.assertEqual(kwargs['repo'], 'id:repo-test')
        entry = view['goalProposals'][0]
        self.assertIn('evaluate', entry)
        self.assertFalse(entry['evaluate']['running'])
        self.assertIsNone(entry['evaluate']['lastResult'])
        self.assertNotIn(str(self.root), json.dumps(view['goalProposals']))

    def test_goals_proposal_evaluate_allowed_while_paused_and_expired(self):
        goals_module.save(self.root, [{
            'id': 'g1', 'title': 'Core', 'priority': 'P0',
            'match': {'labels': ['core'], 'keywords': []},
        }], at=self.at, repo='id:repo-test')
        ops.pause(self.root, scope='global', reason='maintenance', at=self.at)
        self.at = self.at + 48 * HOUR
        with patch.object(center.goals_runner, 'request_evaluate',
                          return_value={'started': True, 'pid': 1234}):
            view = self.call('goals-proposal-evaluate', repo='id:repo-test')
        self.assertIsNotNone(view['goalProposals'])

    def test_goals_proposal_evaluate_duplicate_trigger_is_refused(self):
        goals_module.save(self.root, [{
            'id': 'g1', 'title': 'Core', 'priority': 'P0',
            'match': {'labels': ['core'], 'keywords': []},
        }], at=self.at, repo='id:repo-test')
        with patch.object(center.goals_runner, 'request_evaluate',
                          return_value={'started': False, 'status': 'running'}):
            with self.assertRaisesRegex(ops.OpsError, 'goals_evaluate_running'):
                self.call('goals-proposal-evaluate', repo='id:repo-test')

    def test_goals_proposal_evaluate_validates_repo(self):
        with self.assertRaisesRegex(ops.OpsError, 'goals_repo_required'):
            self.call('goals-proposal-evaluate')
        with self.assertRaisesRegex(ops.OpsError, 'project_not_found'):
            self.call('goals-proposal-evaluate', repo='id:unknown')
