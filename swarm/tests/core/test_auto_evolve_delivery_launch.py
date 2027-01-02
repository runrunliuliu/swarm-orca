"""Issue #699 AD4: shared delivery launch — pre-checks, persisted intent,
idempotent create/send identities and reconcile-only takeover."""

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import auto_evolve_delivery_launch as delivery_launch
import auto_evolve_delivery_policy as delivery_policy
import auto_evolve_delivery_queue as delivery_queue
import auto_evolve_evidence as evidence
import auto_evolve_lifecycle as lifecycle
import auto_evolve_scheduler as scheduler
import auto_evolve_tick as tick
from auto_evolve_fixture import LifecycleCase, params, snapshot, window, \
    change, verification
from auto_evolve_tick_rpc import RpcError


def policy_doc(**overrides):
    doc = {
        'schemaVersion': 1, 'revision': 1, 'enabled': True,
        'agent': 'pi', 'model': 'model',
        'target': {'repo': 'repo-test', 'remote': 'origin', 'branch': 'main'},
        'integration': 'pr',
        'allow': {key: False for key in delivery_policy.ALLOW_KEYS},
        'maxConcurrent': 1, 'maxRetries': 2,
    }
    doc['allow'].update({'commit': True, 'pushSource': True, 'createPr': True,
                         'merge': True, 'closeIssue': True})
    doc.update(overrides)
    return doc


POLICY = policy_doc()
HEAD = 'c' * 40


class FakeCloseout:
    """``delivery_closeout`` preflight/check stand-in returning ``data``."""

    def __init__(self, *, head=HEAD, branch='feature-x', ready=True,
                 reasons=None, reusable=True, check_reasons=None,
                 preflight_error=None, check_error=None):
        self.head = head
        self.branch = branch
        self.ready = ready
        self.reasons = reasons or []
        self.reusable = reusable
        self.check_reasons = check_reasons or []
        self.preflight_error = preflight_error
        self.check_error = check_error
        self.preflight_calls = []
        self.check_calls = []

    def preflight(self, repo, worktree):
        self.preflight_calls.append((repo, worktree))
        if self.preflight_error is not None:
            raise self.preflight_error
        return {'ready': self.ready, 'head': self.head,
                'branch': self.branch, 'reasons': self.reasons}

    def check(self, repo, verification):
        self.check_calls.append((repo, list(verification)))
        if self.check_error is not None:
            raise self.check_error
        return {'reusable': self.reusable, 'reasons': self.check_reasons}


class LaunchCase(LifecycleCase):
    def setUp(self):
        super().setUp()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.worktree = Path(self.tmp.name) / 'wt'
        self.worktree.mkdir()
        self.archive = Path(self.tmp.name) / 'archive'
        self.archive.mkdir()
        (self.archive / 'verification.json').write_text('{"records": []}')
        # The claim gate reads a fresh wall clock; pin it to the same fake
        # epoch the claims are minted at so leases stay live deterministically.
        self.wall_now = 3000
        patcher = mock.patch.object(lifecycle, 'now_ms',
                                    side_effect=lambda: self.wall_now)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.enable()

    def enable(self, doc=None):
        (self.root / 'delivery-policy.json').write_text(
            json.dumps({'deliveryPolicy': doc or POLICY}))

    def accepted(self, at=2000, issue=123, attempt='attempt-1',
                 launch_meta=None):
        """delivered_attempt with the worktree event before acceptance, so
        the listener-built request already carries the worktree selector.
        ``launch_meta`` stamps launch-shape metadata (e.g. a mentored pair's
        ``launchMode: 'mentored'``) onto the attempt-opened event."""
        request = params(attempt, issue)
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(self.root, ref, lifecycle.task_record(request), {
            'origin': 'auto_refill', 'runtimeId': 'runtime-test',
            'archiveDir': str(self.archive),
            'recommendation': {'candidateId': 'pi:default', 'agent': 'pi',
                               'profile': 'default', 'modelId': 'model',
                               'poolId': 'pool'},
            'quotaOpening': snapshot(window()), 'retryAuthorized': False,
            **(launch_meta or {})})
        lifecycle.starting(self.root, ref)
        lifecycle.record_delivery(self.root, ref, {
            'verdict': 'development_started',
            'evidence': {'reason': 'turn-observed'}})
        lifecycle.record_identity(self.root, ref, {
            'ok': True, 'result': {'status': 'verified', 'poolId': 'pool'}})
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        lifecycle._append_event(task_dir, 'worktree', {
            'attemptId': attempt, 'at': at,
            'worktree': {'path': str(self.worktree)}})
        evidence.record_change(self.root, ref, change(attempt=attempt),
                               at=at)
        evidence.record_verification(self.root, ref, verification(), at=at)
        evidence.submit_for_review(self.root, ref, at=at)
        evidence.record_review(self.root, ref, {
            'verdict': 'accepted', 'reviewer': 'reviewer',
            'reviewedHeadSha': 'c' * 40, 'at': at}, at=at)
        return ref

    def pending(self):
        # Watermark before acceptance: the listener-enqueued request is a
        # live 'accepted' pending entry, not backlog.
        delivery_queue.ensure_watermark(self.root, POLICY, 1000)
        return self.accepted()

    def claim(self, ref, at=3000, **kwargs):
        return delivery_queue.claim_delivery(
            self.root, ref['taskKey'], holder='tick:rt', at=at, **kwargs)

    def state(self, ref):
        return delivery_queue.delivery_state(self.root, ref['taskKey'])

    def ops(self, ref):
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        return [e.get('op') for e in lifecycle._events(task_dir)
                if e.get('kind') == 'delivery-queue']

    def advances(self, ref):
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        return [e for e in lifecycle._events(task_dir)
                if e.get('kind') == 'delivery-queue'
                and e.get('op') == 'advance']

    def fake_git(self, remote='origin', ls_remote=''):
        """Only the authorized remote/base probe still goes through ``_git``;
        every checkout-hygiene probe is ``delivery_closeout.preflight``'s."""
        def git(path, *args):
            if args and args[0] == 'ls-remote':
                if args[1] != remote or ls_remote is None:
                    return None
                return ls_remote or \
                    'f' * 40 + '\trefs/heads/' + args[2].split('/')[-1] + '\n'
            return ''
        return git

    def pr_view(self, number=42, **overrides):
        view = {'number': number, 'url': 'https://example.test/pull/%d' % number,
                'state': 'OPEN', 'baseRefName': 'main',
                'headRefName': 'feature-x', 'headRefOid': HEAD,
                'headRepository': {'nameWithOwner': 'example/project'}}
        view.update(overrides)
        return json.dumps(view)

    def fake_gh(self, pulls='[]', pr_view=None):
        def gh(args, cwd, runner=None):
            if args[:2] == ['pr', 'view']:
                return pr_view if pr_view is not None else self.pr_view()
            return pulls
        return gh

    def transport(self, *, create=None, send=None, status=None,
                  instruction='INSTRUCTION', show=None, preexisting=None,
                  send_result=None):
        """Fake host: deterministic create handles like the real runtime,
        a mentor-shaped send receipt, and a terminal inventory for the
        read-only create observation."""
        calls = []
        created = {}
        for handle, worktree_id in (preexisting or []):
            created[handle] = worktree_id

        def transport_fn(metadata, runtime_id, method, params, timeout=60,
                         *, orchestration_request_id=None):
            calls.append({'method': method, 'params': params,
                          'orchestrationRequestId': orchestration_request_id})
            if method == 'taskWorkbench.deliverInstruction':
                return {'ok': True, 'result': {'instruction': instruction}}
            if method == 'terminal.create':
                if isinstance(create, Exception):
                    raise create
                selector = params.get('worktree') or ''
                worktree_id = selector[3:] if selector.startswith('id:') \
                    else selector
                handle = delivery_launch._expected_handle(
                    'local', worktree_id, params.get('clientMutationId'))
                created[handle] = worktree_id
                return {'ok': True, 'result': {
                    'terminal': {'handle': handle, 'worktreeId': worktree_id}}}
            if method == 'terminal.show':
                handle = params.get('terminal')
                if isinstance(show, Exception):
                    raise show
                if handle in created:
                    return {'ok': True, 'result': {'terminal': {
                        'handle': handle, 'worktreeId': created[handle]}}}
                return {'ok': False, 'error': {
                    'code': 'terminal_not_found', 'message': 'no such terminal'}}
            if method == 'terminal.list':
                return {'ok': True, 'result': {'terminals': [
                    {'handle': h, 'worktreeId': w}
                    for h, w in created.items()]}}
            if method == 'terminal.send':
                if isinstance(send, Exception):
                    raise send
                if send_result is not None:
                    return send_result
                return {'ok': True, 'result': {'send': {
                    'handle': params['terminal'], 'accepted': True,
                    'prompt': {'stages': ['input_accepted']}}}}
            if method == 'terminal.agentStatus':
                row = status if status is not None else {
                    'isRunningAgent': True, 'status': 'working'}
                return {'ok': True, 'result': {'agentStatus': row}}
            raise AssertionError('unexpected method ' + method)
        transport_fn.calls = calls
        transport_fn.created = created
        return transport_fn

    def expected_handle(self, ref, claim):
        request = self.state(ref)['request']
        worktree_id = request['worktree'][3:]
        return delivery_launch._expected_handle('local', worktree_id,
                                                claim['opKey'])

    def reviewed_head(self, ref):
        return self.state(ref)['request']['reviewedHead']

    def launch(self, ref, claim, transport, *, at=3000, confirm=False,
               git=None, gh=None, policy=POLICY, store=None, closeout=None):
        git_p = mock.patch.object(delivery_launch, '_git',
                                  git or self.fake_git())
        gh_p = mock.patch.object(delivery_launch, '_gh',
                                 gh or self.fake_gh())
        closeout = closeout or FakeCloseout(head=self.reviewed_head(ref))
        with git_p, gh_p:
            return delivery_launch.launch_claimed(
                self.root, ref['taskKey'], claim, policy=policy, store=store,
                transport=transport, metadata='meta', runtime_id='rt',
                at=at, confirm=confirm, closeout=closeout)


class PrecheckTests(LaunchCase):
    def test_head_drift_blocks_before_any_rpc(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport()
        result = self.launch(ref, claim, transport,
                             closeout=FakeCloseout(head='d' * 40))
        self.assertEqual(result['blocked'], 'delivery_head_drift')
        self.assertEqual(self.state(ref)['stage'], 'blocked')
        self.assertEqual(transport.calls, [])

    def test_dirty_tree_blocks(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport()
        result = self.launch(
            ref, claim, transport,
            closeout=FakeCloseout(ready=False, reasons=[
                {'code': 'worktree_dirty', 'detail': {'count': 1}}]))
        self.assertEqual(result['blocked'], 'worktree_dirty')
        self.assertEqual(transport.calls, [])

    def test_dirty_primary_checkout_blocks(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport()
        result = self.launch(
            ref, claim, transport,
            closeout=FakeCloseout(ready=False, reasons=[
                {'code': 'primary_checkout_dirty',
                 'detail': {'count': 2}}]))
        self.assertEqual(result['blocked'], 'primary_checkout_dirty')
        self.assertEqual(transport.calls, [])

    def test_detached_head_blocks(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport()
        # Closeout reports a detached HEAD as ready with branch=None (it is
        # a note, not a reason); the launch still needs a named branch.
        result = self.launch(ref, claim, transport,
                             closeout=FakeCloseout(branch=None))
        self.assertEqual(result['blocked'], 'delivery_head_detached')
        self.assertEqual(transport.calls, [])

    def test_ambiguous_existing_prs_block(self):
        ref = self.pending()
        claim = self.claim(ref)
        pulls = json.dumps([{'number': 1, 'url': 'u1'},
                            {'number': 2, 'url': 'u2'}])
        transport = self.transport()
        result = self.launch(ref, claim, transport, gh=self.fake_gh(pulls))
        self.assertEqual(result['blocked'], 'delivery_pr_ambiguous')
        self.assertEqual(transport.calls, [])


class LaunchTests(LaunchCase):
    def test_happy_path_persists_intent_before_create_and_send(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport()
        result = self.launch(ref, claim, transport, at=3000)
        self.assertEqual(result['stage'], 'running')
        self.assertEqual(result['handle'], self.expected_handle(ref, claim))
        methods = [c['method'] for c in transport.calls]
        self.assertEqual(methods, ['taskWorkbench.deliverInstruction',
                                   'terminal.create', 'terminal.send'])
        create = transport.calls[1]['params']
        self.assertEqual(create['clientMutationId'], claim['opKey'])
        self.assertIs(create['reconcileExisting'], True)
        self.assertEqual(create['startupAgent'], 'pi')
        self.assertEqual(create['launchPreferences'], {'model': 'model'})
        self.assertEqual(create['presentation'], 'background')
        send = transport.calls[2]
        self.assertEqual(send['orchestrationRequestId'],
                         claim['opKey'] + ':send')
        self.assertIs(send['params']['agentPrompt'], True)
        self.assertIs(send['params']['enter'], True)
        self.assertIn('INSTRUCTION', send['params']['text'])
        # Intent -> created -> running, all bound to the same generation.
        stages = [e.get('stage') for e in self.advances(ref)]
        self.assertEqual(stages, ['launching', 'launching', 'running'])
        state = self.state(ref)
        self.assertEqual(state['stage'], 'running')
        launch = state['detail']['launch']
        self.assertEqual(launch['phase'], 'sent')
        self.assertEqual(launch['terminalHandle'],
                         self.expected_handle(ref, claim))
        self.assertEqual(launch['opKey'], claim['opKey'])

    def test_instruction_rpc_carries_scoped_grant_and_receipt(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport()
        self.launch(ref, claim, transport)
        params = transport.calls[0]['params']
        self.assertEqual(params['worktree'], self.state(ref)['request']
                         ['worktree'])
        self.assertEqual(params['targetBranch'], 'main')
        self.assertEqual(params['grant'], {'commit': True, 'pushSource': True,
                                           'createPr': True})
        self.assertEqual(params['mergePullRequest'], True)
        self.assertEqual(params['closeIssue'], True)
        self.assertEqual(params['issueNumber'], 123)
        self.assertEqual(params['deliveryReceipt']['attemptId'], 'attempt-1')
        self.assertEqual(params['deliveryReceipt']['reviewedHead'],
                         self.reviewed_head(ref))
        self.assertEqual(params['deliveryReceipt']['archiveDir'],
                         str(self.archive))

    def test_existing_pr_reaches_instruction_params(self):
        ref = self.pending()
        claim = self.claim(ref)
        pulls = json.dumps([{'number': 42,
                             'url': 'https://example.test/pull/42'}])
        transport = self.transport()
        self.launch(ref, claim, transport, gh=self.fake_gh(pulls))
        params = transport.calls[0]['params']
        self.assertEqual(params['existingPullRequest'],
                         {'number': 42, 'url': 'https://example.test/pull/42'})

    def test_observed_turn_advances_to_verifying(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport(status={
            'isRunningAgent': True, 'status': 'working'})
        result = self.launch(ref, claim, transport, confirm=True)
        self.assertEqual(result['stage'], 'verifying')
        self.assertEqual(self.state(ref)['stage'], 'verifying')

    def test_unconfirmed_turn_blocks_with_backoff(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport(status={
            'isRunningAgent': True, 'status': 'idle'})
        # launch_delivery.confirm polls until its window closes; shrink it.
        with mock.patch.object(delivery_launch, 'CONFIRM_TIMEOUT', 0.01), \
                mock.patch.object(delivery_launch, 'CONFIRM_POLL', 0.001):
            result = self.launch(ref, claim, transport, confirm=True)
        self.assertEqual(result['blocked'], 'delivery_turn_unconfirmed')
        state = self.state(ref)
        self.assertEqual(state['stage'], 'blocked')
        self.assertIsNotNone(state['nextCheckAt'])
        self.assertEqual(state['detail']['launch']['phase'], 'sent')
        self.assertEqual(state['detail']['launch']['terminalHandle'],
                         self.expected_handle(ref, claim))


class UncertainOutcomeTests(LaunchCase):
    def test_lost_create_blocks_without_mutating_retry(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport(
            create=RpcError('runtime_eof: outcome unknown; reconcile'))
        result = self.launch(ref, claim, transport)
        self.assertTrue(result['blocked'])
        state = self.state(ref)
        launch = state['detail']['launch']
        self.assertEqual(launch['phase'], 'create-unknown')
        # Exactly one create attempt — the uncertain mutation is never
        # retried inside the same claim.
        creates = [c for c in transport.calls
                   if c['method'] == 'terminal.create']
        self.assertEqual(len(creates), 1)
        self.assertEqual(creates[0]['params']['clientMutationId'],
                         claim['opKey'])

    def test_create_observation_adopts_original_handle_and_send_id(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport(
            create=RpcError('runtime_eof: outcome unknown; reconcile'))
        self.launch(ref, claim, transport)
        state = self.state(ref)
        handle = self.expected_handle(ref, claim)
        worktree_id = self.state(ref)['request']['worktree'][3:]
        # The lost create actually landed: the deterministic handle resolves
        # read-only, the original sendRequestId carries the prompt, and no
        # second create or new mutation id appears.
        transport2 = self.transport(
            preexisting=[(handle, worktree_id)],
            status={'isRunningAgent': True, 'status': 'working'})
        claim2 = self.claim(ref, at=state['nextCheckAt'])
        result2 = self.launch(ref, claim2, transport2,
                              at=state['nextCheckAt'], confirm=True)
        self.assertEqual(result2.get('reconciled'), 'create-adopted')
        self.assertEqual(self.state(ref)['stage'], 'verifying')
        self.assertFalse([c for c in transport2.calls
                          if c['method'] == 'terminal.create'])
        sends = [c for c in transport2.calls
                 if c['method'] == 'terminal.send']
        self.assertEqual(len(sends), 1)
        self.assertEqual(sends[0]['orchestrationRequestId'],
                         claim['opKey'] + ':send')
        self.assertEqual(sends[0]['params']['terminal'], handle)

    def test_create_inventory_only_adopts_expected_handle(self):
        wt = 'repo::/work'
        expected = delivery_launch._expected_handle('local', wt, 'op')

        def observe(*rows):
            transport = self.transport(show=RpcError('unavailable'),
                                       preexisting=[('worker', wt), ('mentor', wt), *rows])
            return delivery_launch._observe_create(
                {'worktree': 'id:' + wt}, 'op', client_identity='local',
                transport=transport, metadata={}, runtime_id='test')

        self.assertEqual(observe((expected, wt)), expected)
        with self.assertRaises(delivery_launch.DeliveryLaunchError) as conflict:
            observe((expected, 'other'))
        self.assertEqual(conflict.exception.code, 'terminal_create_identity_conflict')
        for rows, reason in [((), 'absent'), (((None, wt),), 'unattributed')]:
            with self.assertRaises(delivery_launch.DeliveryLaunchError) as caught:
                observe(*rows)
            self.assertTrue(caught.exception.detail[reason])

    def test_create_observation_absent_stays_blocked(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport(
            create=RpcError('runtime_eof: outcome unknown; reconcile'))
        self.launch(ref, claim, transport)
        state = self.state(ref)
        # Unproven absence: an empty inventory cannot rule out a delayed
        # create, so the new claim blocks — it never relaunches and never
        # retries the lost mutation under a new opKey.
        transport2 = self.transport(
            status={'isRunningAgent': True, 'status': 'working'})
        claim2 = self.claim(ref, at=state['nextCheckAt'])
        result2 = self.launch(ref, claim2, transport2,
                              at=state['nextCheckAt'], confirm=True)
        self.assertEqual(result2['blocked'], 'delivery_create_unobserved')
        self.assertEqual(self.state(ref)['stage'], 'blocked')
        self.assertEqual(self.state(ref)['detail']['launch']['phase'],
                         'create-unknown')
        for method in ('terminal.create', 'terminal.send'):
            self.assertFalse([c for c in transport2.calls
                              if c['method'] == method])

    def test_manual_intent_takeover_blocks_without_relaunch(self):
        # Issue #699 AD4 M3: the manual entry persists phase ``intent``
        # before the renderer creates anything. When the settlement report
        # is lost and the lease lapses, the tick takeover reconciles by
        # observation only — an unproven absence blocks; it never mints a
        # second session and never retries the manual create.
        ref = self.pending()
        claim = self.claim(ref, lease_ms=1000)
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'], generation=claim['generation'],
            op_key=claim['opKey'], stage='launching',
            detail={'launch': {'phase': 'intent', 'manual': True,
                               'opKey': claim['opKey'],
                               'generation': claim['generation']}},
            at=3100)
        self.wall_now = 5000
        transport = self.transport(
            status={'isRunningAgent': True, 'status': 'working'})
        claim2 = self.claim(ref, at=5000, lease_ms=1000)
        self.assertTrue(claim2.get('takeover'))
        result = self.launch(ref, claim2, transport, at=5000, confirm=True)
        self.assertEqual(result['blocked'], 'delivery_create_unobserved')
        self.assertEqual(self.state(ref)['stage'], 'blocked')
        for method in ('terminal.create', 'terminal.send'):
            self.assertFalse([c for c in transport.calls
                              if c['method'] == method])

    def test_observation_fault_preserves_sent_and_reconciles(self):
        # A transport fault during turn observation must not reset the
        # request to a fresh launch: PHASE_SENT + handle/opKey/send id
        # survive the block, and the next claim reconciles — zero new
        # create/send (pre-delivery review, issue #699).
        ref = self.pending()
        claim = self.claim(ref, lease_ms=1000)
        transport = self.transport()
        with mock.patch.object(delivery_launch, '_observe_turn',
                               side_effect=RpcError('runtime_eof: lost')):
            result = self.launch(ref, claim, transport, at=3000,
                                 confirm=True)
        self.assertTrue(result['blocked'])
        launch = self.state(ref)['detail']['launch']
        self.assertEqual(launch['phase'], 'sent')
        self.assertEqual(launch['terminalHandle'],
                         self.expected_handle(ref, claim))
        self.assertEqual(launch['sendRequestId'], claim['opKey'] + ':send')
        # Reclaim after backoff: reconcile-only — a live agent with a proven
        # turn readopts verifying; never a second session.
        self.wall_now = 700000
        transport2 = self.transport(
            status={'isRunningAgent': True, 'status': 'working'})
        claim2 = self.claim(ref, at=700000, lease_ms=1000)
        result2 = self.launch(ref, claim2, transport2, at=700000,
                              confirm=True)
        self.assertEqual(result2.get('reconciled'), 'turn-observed')
        self.assertEqual(self.state(ref)['stage'], 'verifying')
        for method in ('terminal.create', 'terminal.send'):
            self.assertFalse([c for c in transport2.calls
                              if c['method'] == method])

    def test_definite_create_refusal_allows_next_claim_normal_launch(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport(
            create=RpcError('agent_unavailable', code='agent_unavailable'))
        result = self.launch(ref, claim, transport)
        self.assertEqual(result['blocked'], 'agent_unavailable')
        state = self.state(ref)
        # A refused create persisted no launch phase: the next claim is a
        # normal launch, not a reconcile.
        self.assertNotIn('phase', state['detail']['launch'])

    def test_lost_send_blocks_and_takeover_never_resends(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport(
            send=RpcError('runtime_timeout: reconcile; do not resubmit'))
        result = self.launch(ref, claim, transport)
        self.assertTrue(result['blocked'])
        state = self.state(ref)
        self.assertEqual(state['stage'], 'blocked')
        launch = state['detail']['launch']
        self.assertEqual(launch['phase'], 'created')
        self.assertEqual(launch['sendOutcome'], 'unknown')
        # Re-claim after backoff: reconcile-only, agent alive but no turn.
        transport2 = self.transport(status={
            'isRunningAgent': True, 'status': 'idle'})
        claim2 = self.claim(ref, at=state['nextCheckAt'])
        self.assertFalse(claim2.get('takeover'))
        result2 = self.launch(ref, claim2, transport2, at=state['nextCheckAt'])
        self.assertEqual(result2['blocked'], 'delivery_send_unconfirmed')
        sends = [c for c in transport2.calls if c['method'] == 'terminal.send']
        self.assertEqual(sends, [])
        creates = [c for c in transport2.calls
                   if c['method'] == 'terminal.create']
        self.assertEqual(creates, [])

    def test_takeover_adopts_proven_turn_without_relaunch(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport(
            send=RpcError('runtime_eof: outcome unknown; reconcile'))
        self.launch(ref, claim, transport)
        state = self.state(ref)
        transport2 = self.transport(status={
            'isRunningAgent': True, 'status': 'working'})
        claim2 = self.claim(ref, at=state['nextCheckAt'])
        result2 = self.launch(ref, claim2, transport2,
                              at=state['nextCheckAt'])
        self.assertEqual(result2['reconciled'], 'turn-observed')
        self.assertEqual(self.state(ref)['stage'], 'verifying')
        for method in ('terminal.create', 'terminal.send'):
            self.assertFalse([c for c in transport2.calls
                              if c['method'] == method])

    def test_takeover_of_verifying_readopts_live_agent(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport()
        self.launch(ref, claim, transport, confirm=True)
        self.assertEqual(self.state(ref)['stage'], 'verifying')
        # Force the lease to expire and take over the ACTIVE stage.
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        events = lifecycle._events(task_dir)
        state = self.state(ref)
        self.assertEqual(state['detail']['launch']['phase'], 'turn')
        claim2 = self.claim(ref, at=state['lease']['expiresAt'] + 1)
        self.assertTrue(claim2.get('takeover'))
        transport2 = self.transport(status={
            'isRunningAgent': True, 'status': 'idle'})
        result2 = self.launch(ref, claim2, transport2,
                              at=state['lease']['expiresAt'] + 1)
        self.assertEqual(result2['reconciled'], 'turn-readopted')
        self.assertEqual(self.state(ref)['stage'], 'verifying')
        for method in ('terminal.create', 'terminal.send'):
            self.assertFalse([c for c in transport2.calls
                              if c['method'] == method])


if __name__ == '__main__':
    unittest.main()


class GateTests(LaunchCase):
    """Item-1 gates: fresh policy evaluate, coherence, stops, attempt and
    verification freshness — re-proved before create and before send."""

    def test_policy_revocation_blocks_launch(self):
        ref = self.pending()
        claim = self.claim(ref)
        # The policy file now disables delivery entirely; the sweep's copy
        # is stale, so the launcher must resolve fresh and refuse.
        self.enable(policy_doc(enabled=False))
        transport = self.transport()
        result = self.launch(ref, claim, transport, policy=None)
        self.assertEqual(result['blocked'], 'delivery_disabled')
        self.assertEqual(transport.calls, [])

    def test_policy_widening_never_reaches_the_grant(self):
        ref = self.pending()
        claim = self.claim(ref)
        # archiveAfter was false at enqueue (not in request.actions); a
        # widened policy must not smuggle it into the instruction grant.
        widened = policy_doc()
        widened['allow']['archiveAfter'] = True
        widened['revision'] = 2
        self.enable(widened)
        transport = self.transport()
        result = self.launch(ref, claim, transport, policy=None)
        self.assertEqual(result['stage'], 'running')
        params = transport.calls[0]['params']
        self.assertIs(params['archiveAfter'], False)

    def test_revoked_action_blocks_before_create(self):
        ref = self.pending()
        claim = self.claim(ref)
        narrowed = policy_doc()
        narrowed['allow']['createPr'] = False
        narrowed['allow']['merge'] = False
        narrowed['revision'] = 2
        self.enable(narrowed)
        transport = self.transport()
        result = self.launch(ref, claim, transport, policy=None)
        self.assertEqual(result['blocked'], 'delivery_not_authorized')
        self.assertFalse([c for c in transport.calls
                          if c['method'] == 'terminal.create'])

    def test_incoherent_merge_allow_blocks(self):
        # Enqueue under a policy whose allow set is self-consistent for the
        # request, then evaluate merge-without-createPr-and-no-existing-PR.
        incoherent = policy_doc()
        incoherent['allow']['createPr'] = False
        incoherent['allow']['closeIssue'] = False
        incoherent['allow']['archiveAfter'] = False
        self.enable(incoherent)
        delivery_queue.ensure_watermark(self.root, incoherent, 500)
        ref = self.accepted()
        claim = self.claim(ref)
        transport = self.transport()
        result = self.launch(ref, claim, transport, policy=None)
        self.assertEqual(result['blocked'], 'delivery_allow_incoherent')
        self.assertEqual(transport.calls, [])

    def test_active_repo_stop_blocks_launch(self):
        ref = self.pending()
        claim = self.claim(ref)
        store = scheduler.open_store(self.root, clock=lambda: 3000)
        store.pause(scope='repo', target='id:repo-test', code='user_pause',
                    reason='halt deliveries', at=2500)
        transport = self.transport()
        result = self.launch(ref, claim, transport, store=store)
        self.assertEqual(result['blocked'], 'delivery_stop_active')
        self.assertEqual(transport.calls, [])

    def test_stale_verification_at_entry_launches_for_rerun(self):
        ref = self.pending()
        claim = self.claim(ref)
        # Stale-at-entry is not a launch blocker: the instruction's
        # mandatory step-2 closeout check reruns and re-records, and the
        # agent stops before integration if the rerun fails.
        closeout = FakeCloseout(reusable=False, check_reasons=[
            {'code': 'verification_failed',
             'command': 'tests/run_offline.sh'}])
        result = self.launch(ref, claim, self.transport(), closeout=closeout)
        self.assertEqual(result['stage'], 'running')
        self.assertEqual(len(closeout.check_calls), 3)

    def test_missing_verification_file_launches_for_rerun(self):
        ref = self.pending()
        claim = self.claim(ref)
        (self.archive / 'verification.json').unlink()
        # A missing file is maximally stale evidence, not invalid HEAD or a
        # dirty tree: the delivery flow records fresh verification itself.
        result = self.launch(ref, claim, self.transport())
        self.assertEqual(result['stage'], 'running')

    def test_missing_archive_dir_blocks_launch(self):
        ref = self.pending()
        # The hash-chained ledger always records attempt-opened; an attempt
        # id with no such event leaves the evidence archive unnameable, so
        # the gate refuses — the instruction could not mandate the rerun.
        request = dict(self.state(ref)['request'], attemptId='attempt-ghost')
        with self.assertRaises(delivery_launch.DeliveryLaunchError) as ctx:
            delivery_launch._verification_gate(
                self.root, ref['taskKey'], request, closeout=FakeCloseout())
        self.assertEqual(ctx.exception.code,
                         'delivery_archive_dir_missing')

    def test_lease_expiring_mid_launch_loses_the_claim(self):
        ref = self.pending()
        claim = self.claim(ref)
        expires = self.state(ref)['lease']['expiresAt']
        transport = self.transport()
        real = transport

        def expiring_transport(metadata, runtime_id, method, params,
                               timeout=60, *, orchestration_request_id=None):
            # The lease dies during the create RPC: the gate re-proved
            # before the send must read a fresh wall clock and lose.
            if method == 'terminal.create':
                self.wall_now = expires + 1
            return real(metadata, runtime_id, method, params, timeout,
                        orchestration_request_id=orchestration_request_id)

        result = self.launch(ref, claim, expiring_transport)
        self.assertTrue(result.get('claimLost'))
        self.assertFalse([c for c in real.calls
                          if c['method'] == 'terminal.send'])

    def test_primary_checkout_blocks(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport()
        result = self.launch(
            ref, claim, transport,
            closeout=FakeCloseout(ready=False, reasons=[
                {'code': 'primary_checkout_selected',
                 'detail': 'modification work belongs in a linked worktree'}]))
        self.assertEqual(result['blocked'], 'primary_checkout_selected')
        self.assertEqual(transport.calls, [])

    def test_unreachable_remote_blocks(self):
        ref = self.pending()
        claim = self.claim(ref)
        transport = self.transport()
        # The configured remote 'origin' is unreachable from this worktree.
        result = self.launch(ref, claim, transport,
                             git=self.fake_git(remote='upstream'))
        self.assertEqual(result['blocked'], 'delivery_remote_unreachable')
        self.assertEqual(transport.calls, [])


class PullRequestGateTests(LaunchCase):
    """A reconciled existing PR must provably belong to this delivery."""

    def _with_pr(self, **view_overrides):
        ref = self.pending()
        claim = self.claim(ref)
        pulls = json.dumps([{'number': 42,
                             'url': 'https://example.test/pull/42'}])
        gh = self.fake_gh(pulls, pr_view=self.pr_view(**view_overrides))
        return ref, claim, gh

    def test_wrong_pr_base_blocks(self):
        ref, claim, gh = self._with_pr(baseRefName='release')
        result = self.launch(ref, claim, self.transport(), gh=gh)
        self.assertEqual(result['blocked'], 'delivery_pr_base_mismatch')

    def test_wrong_pr_repo_blocks(self):
        ref, claim, gh = self._with_pr(
            headRepository={'nameWithOwner': 'evil/fork'})
        result = self.launch(ref, claim, self.transport(), gh=gh)
        self.assertEqual(result['blocked'], 'delivery_pr_repo_mismatch')

    def test_wrong_pr_head_blocks(self):
        ref, claim, gh = self._with_pr(headRefOid='e' * 40)
        result = self.launch(ref, claim, self.transport(), gh=gh)
        self.assertEqual(result['blocked'], 'delivery_pr_head_mismatch')

    def test_closed_pr_blocks(self):
        ref, claim, gh = self._with_pr(state='MERGED')
        result = self.launch(ref, claim, self.transport(), gh=gh)
        self.assertEqual(result['blocked'], 'delivery_pr_not_open')

    def test_verified_existing_pr_launches(self):
        ref, claim, gh = self._with_pr()
        transport = self.transport()
        result = self.launch(ref, claim, transport, gh=gh)
        self.assertEqual(result['stage'], 'running')
        params = transport.calls[0]['params']
        self.assertEqual(params['existingPullRequest'],
                         {'number': 42,
                          'url': 'https://example.test/pull/42'})


class TickSweepTests(LaunchCase):
    """Issue #699 acceptance through the real tick sweep: an independent
    acceptance and a mentored-pair acceptance each auto-launch exactly once
    — the queue request is identical either way, so one parameterized
    fixture proves both. Live RPC parameter names were checked against the
    host handlers (terminal.create/send, taskWorkbench.deliverInstruction)."""

    MENTOR_META = {'launchMode': 'mentored', 'mentorPool': 'mpool',
                   'mentorAgent': 'claude',
                   'mentorCandidateId': 'claude:default',
                   'mentorProfile': 'default', 'mentorModelId': 'model'}

    def _round(self, transport):
        args = SimpleNamespace(state_dir=str(self.root), metadata='fake',
                               runtime_id='rt', status_timeout=30,
                               worktree_limit=200, execute=True)
        return tick.Round(args, transport, lambda: self.wall_now,
                          lambda: self.wall_now / 1000, lambda _: None)

    def _sweep(self, rnd):
        with mock.patch.object(delivery_launch, '_git', self.fake_git()), \
                mock.patch.object(delivery_launch, '_gh', self.fake_gh()), \
                mock.patch.object(delivery_launch, '_Closeout',
                                  lambda: FakeCloseout(head=HEAD)):
            rnd._sync_delivery_queue()

    @staticmethod
    def _mutations(transport):
        return ({method: [c for c in transport.calls if c['method'] == method]
                 for method in ('terminal.create', 'terminal.send')})

    def test_independent_and_mentored_acceptances_launch_once(self):
        doc = policy_doc(maxConcurrent=2)
        self.enable(doc)
        delivery_queue.ensure_watermark(self.root, doc, 1000)
        independent = self.accepted(issue=123, at=2000)
        mentored = self.accepted(issue=124, at=2001, launch_meta=self.MENTOR_META)
        # The mentored attempt really did record its launch shape.
        task_dir = self.root / 'ledger' / 'tasks' / mentored['taskKey']
        opened = [e for e in lifecycle._events(task_dir)
                  if e.get('kind') == 'attempt-opened']
        self.assertEqual(opened[-1].get('launchMode'), 'mentored')

        transport = self.transport()
        rnd = self._round(transport)
        self._sweep(rnd)
        first = self._mutations(transport)
        self.assertEqual(len(first['terminal.create']), 2)
        self.assertEqual(len(first['terminal.send']), 2)
        sync = rnd.report['deliveryQueueSync']
        self.assertEqual(
            {row['taskKey'] for row in sync['launches']},
            {independent['taskKey'], mentored['taskKey']})
        for ref in (independent, mentored):
            self.assertEqual(self.state(ref)['stage'], 'verifying')

        # A second sweep at the same clock claims nothing: live leases and
        # ACTIVE stages are not claimable.
        self._sweep(rnd)
        self.assertEqual(self._mutations(transport), first)

        # Lease expiry: the next sweep reconciles by observation only —
        # adopting the proven turns, never minting a second session.
        self.wall_now = 3000 + delivery_queue.DEFAULT_LEASE_MS + 1
        self._sweep(self._round(transport))
        self.assertEqual(self._mutations(transport), first)
        for ref in (independent, mentored):
            self.assertEqual(self.state(ref)['stage'], 'verifying')
