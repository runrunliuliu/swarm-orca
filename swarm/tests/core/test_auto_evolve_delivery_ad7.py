"""Issue #702 AD7: unattended delivery loop over isolated git/host fixtures.

The loop is exercised through ``auto_evolve_tick.Round._sync_delivery_queue``
with a real bare remote, a real primary checkout plus linked worktree, and a
fake runtime transport. Nothing here touches Orca, GitHub or a real remote:
``gh`` is stubbed, the remote is a local bare repository whose path tail still
matches the task's provider identity, and every host mutation is a recorded
fake call.
"""

import hashlib
import json
import subprocess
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
import auto_evolve_taskflow as taskflow
import auto_evolve_tick as tick
import delivery_archive
from auto_evolve_fixture import LifecycleCase, change, params, snapshot, \
    verification, window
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
                         'merge': True})
    doc.update(overrides)
    return doc


POLICY = policy_doc()
PR_ONLY = policy_doc()
PR_ONLY['allow']['merge'] = False
ARCHIVE_AFTER = policy_doc()
ARCHIVE_AFTER['allow']['archiveAfter'] = True


class Ad7Case(LifecycleCase):
    def setUp(self):
        super().setUp()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name).resolve()
        # The bare remote lives under .../example/project.git so the launcher's
        # provider-identity remote check (`*/example/project`) matches the
        # fixture's github.com/example/project identity without any network.
        self.remote = base / 'example' / 'project.git'
        self.remote.parent.mkdir(parents=True)
        self.primary = base / 'primary'
        self.worktree = base / 'wt'
        self.plain = base / 'plain'
        self.archive_root = base / 'archive-root'
        self.attempt_archive = base / 'attempt-archive'
        self.plain.mkdir()
        self.archive_root.mkdir()
        self.attempt_archive.mkdir()
        self._git_init_remote()
        self.head = self._commit_worktree()
        self.wall_now = 3000
        patcher = mock.patch.object(lifecycle, 'now_ms',
                                    side_effect=lambda: self.wall_now)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.enable()
        delivery_queue.ensure_watermark(self.root, POLICY, 1000)

    # ------------------------------------------------------------- fixture

    def _run(self, *args, cwd=None):
        completed = subprocess.run(
            ['git', '-C', str(cwd or self.primary), *args],
            check=True, capture_output=True, text=True)
        return completed.stdout.strip()

    def _git_init_remote(self):
        subprocess.run(['git', 'init', '--bare', str(self.remote)],
                       check=True, capture_output=True, text=True)
        subprocess.run(['git', 'clone', str(self.remote), str(self.primary)],
                       check=True, capture_output=True, text=True)
        self._run('symbolic-ref', 'HEAD', 'refs/heads/main')
        self._run('config', 'user.email', 'ad7@example.test')
        self._run('config', 'user.name', 'AD7')
        (self.primary / 'README.md').write_text('base\n')
        self._run('add', 'README.md')
        self._run('commit', '-m', 'base')
        self._run('push', '-u', 'origin', 'main')
        self.base = self._run('rev-parse', 'HEAD')
        self._run('worktree', 'add', str(self.worktree), '-b', 'feature-x',
                  'main')

    def _commit_worktree(self):
        (self.worktree / 'feature.txt').write_text('feature\n')
        self._run('add', 'feature.txt', cwd=self.worktree)
        self._run('commit', '-m', 'feature', cwd=self.worktree)
        head = self._run('rev-parse', 'HEAD', cwd=self.worktree)
        self._run('push', '-u', 'origin', 'feature-x', cwd=self.worktree)
        return head

    def write_attempt_archive(self, *, report=True):
        log = self.attempt_archive / 'verification.log'
        log.write_bytes(b'tests passed\n')
        record = {
            'command': 'tests/run_offline.sh --modules core.test_ad7',
            'cwd': str(self.worktree), 'startedAt': 10, 'finishedAt': 20,
            'exitCode': 0, 'passed': True, 'headSha': self.head,
            'scope': 'targeted',
            'log': {'path': str(log),
                    'sha256': hashlib.sha256(log.read_bytes()).hexdigest()},
        }
        (self.attempt_archive / 'verification.json').write_text(
            json.dumps([record]))
        if report:
            (self.attempt_archive / 'report.md').write_text(
                '# worker report\n\nimplemented and verified\n')

    def enable(self, doc=None):
        (self.root / 'delivery-policy.json').write_text(
            json.dumps({'deliveryPolicy': doc or POLICY}))

    def accepted(self, at=2000, issue=123, attempt='attempt-1'):
        request = params(attempt, issue)
        request['baseBranch'] = self.base
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(self.root, ref, lifecycle.task_record(request), {
            'origin': 'auto_refill', 'runtimeId': 'runtime-test',
            'archiveDir': str(self.attempt_archive),
            'recommendation': {'candidateId': 'pi:default', 'agent': 'pi',
                               'profile': 'default', 'modelId': 'model',
                               'poolId': 'pool'},
            'quotaOpening': snapshot(window()), 'retryAuthorized': False})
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
        evidence.record_change(self.root, ref, change(
            attempt=attempt, worktree=str(self.worktree), baseSha=self.base,
            headSha=self.head), at=at)
        evidence.record_verification(self.root, ref, verification(
            head=self.head, cwd=str(self.worktree)), at=at)
        evidence.submit_for_review(self.root, ref, at=at)
        evidence.record_review(self.root, ref, {
            'verdict': 'accepted', 'reviewer': 'reviewer',
            'reviewedHeadSha': self.head, 'at': at}, at=at)
        return ref

    def state(self, ref):
        return delivery_queue.delivery_state(self.root, ref['taskKey'])

    def closeout(self, ref):
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        return [event for event in lifecycle._events(task_dir)
                if event.get('kind') == 'delivery-closeout']

    # -------------------------------------------------------------- doubles

    def fake_gh(self, pulls='[]'):
        def gh(args, cwd, runner=None):
            if args[:2] == ['pr', 'view']:
                return json.dumps({
                    'number': 7, 'url': 'https://github.com/example/project/pull/7',
                    'state': 'OPEN', 'baseRefName': 'main',
                    'headRefName': 'feature-x', 'headRefOid': self.head,
                    'headRepository': {'nameWithOwner': 'example/project'}})
            return pulls
        return gh

    def transport(self, *, create_exc=None, send_exc=None, status=None,
                  archive_root=None, worktree_set_exc=None):
        calls = []
        created = {}

        def transport_fn(metadata, runtime_id, method, params, timeout=60,
                         *, orchestration_request_id=None):
            calls.append({'method': method, 'params': params,
                          'orchestrationRequestId': orchestration_request_id})
            if method == 'taskWorkbench.deliverInstruction':
                return {'ok': True, 'result': {'instruction': 'INSTRUCTION'}}
            if method == 'taskWorkbench.deliverArchiveRoot':
                return {'ok': True, 'result': {
                    'archiveRoot': str(archive_root or self.archive_root)}}
            if method == 'terminal.create':
                if isinstance(create_exc, Exception):
                    raise create_exc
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
                if isinstance(send_exc, Exception):
                    raise send_exc
                return {'ok': True, 'result': {'send': {
                    'handle': params['terminal'], 'accepted': True,
                    'prompt': {'stages': ['input_accepted']}}}}
            if method == 'terminal.agentStatus':
                row = status if status is not None else {
                    'isRunningAgent': True, 'status': 'working'}
                return {'ok': True, 'result': {'agentStatus': row}}
            if method == 'terminal.agentTurnEvidence':
                return {'ok': True, 'result': {}}
            if method == 'worktree.set':
                if isinstance(worktree_set_exc, Exception):
                    raise worktree_set_exc
                return {'ok': True, 'result': {'worktree': {
                    'handle': 'wt-handle', 'isArchived': True,
                    'evidenceArchive': params.get('evidenceArchive')}}}
            raise AssertionError('unexpected method ' + method)

        transport_fn.calls = calls
        transport_fn.created = created
        return transport_fn

    def round(self, transport):
        args = SimpleNamespace(
            state_dir=str(self.root), metadata='meta', runtime_id='rt',
            execute=True, reconcile_only=False, launch_file=None,
            host_config=None, status_timeout=30, worktree_limit=200,
            authorization_file=None)
        instance = tick.Round(args, transport, clock=lambda: self.wall_now,
                              monotonic=lambda: 0.0, sleep=lambda _s: None)
        instance.report['result'] = {}
        return instance

    def sync(self, transport, *, result=None, stops=None):
        instance = self.round(transport)
        instance.report['result'] = {} if result is None else result
        if stops is not None:
            instance.report['stops'] = stops
        with mock.patch.object(delivery_launch, '_gh', self.fake_gh()):
            instance._sync_delivery_queue()
        return instance.report.get('deliveryQueueSync') or {}

    def merge_and_record(self, ref, *, pr_url=True):
        self._run('merge', '--no-ff', 'feature-x', '-m', 'merge feature-x')
        merge_sha = self._run('rev-parse', 'HEAD')
        self._run('push', 'origin', 'main')
        pr = {'url': 'https://github.com/example/project/pull/7',
              'state': 'merged', 'baseBranch': 'main', 'headSha': self.head}
        if pr_url:
            recorded = taskflow.sync_task_delivery(
                self.root, ref['taskKey'], at=self.wall_now, policy=POLICY,
                actor='system:tick', repo_dir=str(self.plain),
                target_branch='main', pr=pr)
        else:
            recorded = taskflow.sync_task_delivery(
                self.root, ref['taskKey'], at=self.wall_now, policy=POLICY,
                actor='system:tick', repo_dir=str(self.plain),
                target_branch='main')
        self.assertTrue(recorded['merged'])
        return merge_sha


class DisabledAndModesTests(Ad7Case):
    def test_disabled_policy_never_claims_or_launches(self):
        self.enable(policy_doc(enabled=False))
        ref = self.accepted()
        transport = self.transport()
        outcome = self.sync(transport)
        self.assertNotIn('launches', outcome)
        self.assertNotIn('closeouts', outcome)
        self.assertIsNone(self.state(ref))
        self.assertEqual(transport.calls, [])

    def test_pr_only_mode_launches_but_never_records_merge(self):
        self.enable(PR_ONLY)
        delivery_queue.ensure_watermark(self.root, PR_ONLY, 1000)
        ref = self.accepted()
        transport = self.transport()
        outcome = self.sync(transport)
        self.assertEqual(outcome['launches'][0]['stage'], 'verifying')
        request = self.state(ref)['request']
        self.assertNotIn('merge', request['actions'])
        instruction = next(c for c in transport.calls
                           if c['method'] == 'taskWorkbench.deliverInstruction')
        self.assertEqual(instruction['params']['grant'],
                         {'commit': True, 'pushSource': True, 'createPr': True})
        self.assertIs(instruction['params']['mergePullRequest'], False)
        # The same claim is not re-launched: the queue stays in verifying.
        again = self.sync(transport)
        self.assertNotIn('launches', again)
        self.assertEqual(self.state(ref)['stage'], 'verifying')

    def test_allow_merge_runs_launch_merge_closeout_to_delivered(self):
        self.write_attempt_archive()
        ref = self.accepted()
        transport = self.transport()
        outcome = self.sync(transport)
        self.assertEqual(outcome['launches'][0]['stage'], 'verifying')
        self.assertEqual(self.state(ref)['stage'], 'verifying')
        create = next(c for c in transport.calls
                      if c['method'] == 'terminal.create')
        self.assertEqual(create['params']['clientMutationId'],
                         self.state(ref)['detail']['launch']['opKey'])
        self.assertEqual(create['params']['presentation'], 'background')
        send = next(c for c in transport.calls
                    if c['method'] == 'terminal.send')
        self.assertTrue(send['params']['agentPrompt'])
        self.assertEqual(send['orchestrationRequestId'],
                         create['params']['clientMutationId'] + ':send')

        self.merge_and_record(ref)
        outcome = self.sync(transport)
        closeouts = outcome.get('closeouts') or []
        self.assertEqual(closeouts[0]['state'], 'delivered', closeouts)
        state = self.state(ref)
        self.assertEqual(state['stage'], 'delivered')
        sections = [e.get('section') for e in self.closeout(ref)
                    if e.get('op') == 'mark']
        for name in ('pr', 'merge', 'verification', 'report', 'session',
                     'evidence', 'workspace'):
            self.assertIn(name, sections)
        evidence_mark = next(e for e in self.closeout(ref)
                             if e.get('op') == 'mark'
                             and e.get('section') == 'evidence')
        archive_path = evidence_mark['value']['path']
        self.assertTrue(Path(archive_path).is_dir())
        confirmed = delivery_archive.lookup(str(self.archive_root),
                                            issue=123,
                                            worktree='id:repo-test::%s'
                                            % self.worktree)
        self.assertEqual(confirmed['state'], 'archived')
        # archiveAfter was not allowed, so the workspace row was never touched.
        self.assertFalse([c for c in transport.calls
                          if c['method'] == 'worktree.set'])

    def test_archive_after_archives_workspace_once_with_evidence(self):
        self.enable(ARCHIVE_AFTER)
        delivery_queue.ensure_watermark(self.root, ARCHIVE_AFTER, 1000)
        self.write_attempt_archive()
        ref = self.accepted()
        transport = self.transport()
        self.sync(transport)
        self.merge_and_record(ref)
        outcome = self.sync(transport)
        self.assertEqual(outcome['closeouts'][0]['state'], 'delivered')
        sets = [c for c in transport.calls if c['method'] == 'worktree.set']
        self.assertEqual(len(sets), 1)
        self.assertIs(sets[0]['params']['isArchived'], True)
        self.assertEqual(sets[0]['params']['evidenceArchive']['state'],
                         'directory')
        self.assertTrue(sets[0]['params']['evidenceArchive']['path'])

    def test_archive_root_missing_blocks_without_fabricating(self):
        self.write_attempt_archive()
        ref = self.accepted()
        transport = self.transport(archive_root=None)
        # Force the host RPC to withhold the root.
        original = transport

        def no_root(metadata, runtime_id, method, params, timeout=60,
                    *, orchestration_request_id=None):
            if method == 'taskWorkbench.deliverArchiveRoot':
                return {'ok': False, 'error': {'code': 'unavailable',
                                               'message': 'no root'}}
            return original(metadata, runtime_id, method, params, timeout,
                            orchestration_request_id=orchestration_request_id)
        no_root.calls = transport.calls
        no_root.created = transport.created
        self.sync(transport)  # launch under the normal transport
        self.merge_and_record(ref)
        outcome = self.sync(no_root)
        self.assertEqual(outcome['closeouts'][0]['state'], 'blocked')
        self.assertEqual(outcome['closeouts'][0]['reason'],
                         'archive_root_missing')
        self.assertEqual(self.state(ref)['stage'], 'blocked')
        self.assertFalse([e for e in self.closeout(ref)
                          if e.get('op') == 'mark'
                          and e.get('section') == 'evidence'])

    def test_writer_busy_and_stops_skip_delivery_writes(self):
        ref = self.accepted()
        transport = self.transport()
        self.assertEqual(self.sync(transport, result={'reason': 'writer_busy'}),
                         {})
        self.assertEqual(self.sync(transport, stops=[{'code': 'user_pause'}]),
                         {})
        state = self.state(ref)
        self.assertEqual(state['stage'], 'pending')
        self.assertEqual(state['claims'], 0)
        self.assertIsNone(state['lease'])
        self.assertEqual(transport.calls, [])

    def test_revoked_merge_allow_blocks_launch_before_host_writes(self):
        ref = self.accepted()
        # Materialize the request while merge is allowed, then revoke it before
        # the claim: the fresh policy gate must refuse before any RPC.
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=POLICY,
                                 at=2000)
        self.enable(PR_ONLY)
        transport = self.transport()
        outcome = self.sync(transport)
        self.assertEqual(outcome['launches'][0]['blocked'],
                         'delivery_not_authorized')
        self.assertEqual(self.state(ref)['stage'], 'blocked')
        self.assertEqual(transport.calls, [])

    def test_revoked_archive_after_keeps_workspace_retained(self):
        self.enable(ARCHIVE_AFTER)
        delivery_queue.ensure_watermark(self.root, ARCHIVE_AFTER, 1000)
        self.write_attempt_archive()
        ref = self.accepted()
        transport = self.transport()
        self.sync(transport)
        self.merge_and_record(ref)
        # The request was enqueued with archiveAfter; narrowing the live policy
        # before closeout must not archive the workspace behind its back.
        self.enable(POLICY)
        outcome = self.sync(transport)
        self.assertEqual(outcome['closeouts'][0]['state'], 'delivered')
        workspace = next(e for e in self.closeout(ref)
                         if e.get('op') == 'mark'
                         and e.get('section') == 'workspace')
        self.assertEqual(workspace['value']['state'], 'retained')
        self.assertFalse([c for c in transport.calls
                          if c['method'] == 'worktree.set'])

    def test_disabled_policy_after_merge_defers_closeout(self):
        self.write_attempt_archive()
        ref = self.accepted()
        transport = self.transport()
        self.sync(transport)
        self.merge_and_record(ref)
        delivery_queue.sync_task(self.root, ref['taskKey'], policy=POLICY,
                                 at=self.wall_now)
        self.assertEqual(self.state(ref)['stage'], 'merged')
        self.enable(policy_doc(enabled=False))
        outcome = self.sync(transport)
        self.assertNotIn('closeouts', outcome)
        self.assertEqual(self.state(ref)['stage'], 'merged')
        self.enable(POLICY)
        outcome = self.sync(transport)
        self.assertEqual(outcome['closeouts'][0]['state'], 'delivered')

    def test_manual_claim_launch_and_post_delivery_resync(self):
        self.write_attempt_archive()
        ref = self.accepted()
        transport = self.transport()
        policy = delivery_queue.resolve_policy(self.root)
        with mock.patch.object(delivery_launch, '_gh', self.fake_gh()):
            claim = delivery_queue.claim_for_launch(
                self.root, ref['taskKey'], holder='manual:op',
                at=self.wall_now, policy=policy,
                expect={'attemptId': 'attempt-1', 'reviewedHead': self.head})
            result = delivery_launch.launch_claimed(
                self.root, ref['taskKey'], claim, policy=policy, store=None,
                transport=transport, metadata='meta', runtime_id='rt',
                at=self.wall_now, confirm=True)
        self.assertEqual(result['stage'], 'verifying')
        self.merge_and_record(ref)
        outcome = self.sync(transport)
        self.assertEqual(outcome['closeouts'][0]['state'], 'delivered')
        task_dir = self.root / 'ledger' / 'tasks' / ref['taskKey']
        events = lifecycle._events(task_dir)
        self.assertEqual(sum(1 for e in events
                             if e.get('kind') == 'task-record'
                             and e.get('recordType') == 'delivery'
                             and (e.get('record') or {}).get('merged') is True),
                         1)
        self.assertEqual(sum(1 for e in self.closeout(ref)
                             if e.get('op') == 'result'
                             and e.get('state') == 'delivered'), 1)
        creates = [c for c in transport.calls
                   if c['method'] == 'terminal.create']
        sends = [c for c in transport.calls
                 if c['method'] == 'terminal.send']
        self.assertEqual(len(creates), 1)
        self.assertEqual(len(sends), 1)
        outcome = self.sync(transport)
        self.assertNotIn('launches', outcome)
        self.assertNotIn('closeouts', outcome)
        self.assertEqual(len([c for c in transport.calls
                              if c['method'] == 'terminal.create']), 1)
        self.assertEqual(len([c for c in transport.calls
                              if c['method'] == 'terminal.send']), 1)


class ConcurrencyAndReconcileTests(Ad7Case):
    def test_max_concurrent_claims_one_launch_per_sweep(self):
        self.write_attempt_archive()
        first = self.accepted(issue=123, attempt='attempt-1')
        second = self.accepted(issue=124, attempt='attempt-1')
        transport = self.transport()
        outcome = self.sync(transport)
        self.assertEqual(len(outcome['launches']), 1)
        stages = {self.state(first)['stage'], self.state(second)['stage']}
        self.assertEqual(stages, {'verifying', 'pending'})
        creates = [c for c in transport.calls
                   if c['method'] == 'terminal.create']
        self.assertEqual(len(creates), 1)

    def test_uncertain_create_reconciles_before_any_retry(self):
        self.write_attempt_archive()
        ref = self.accepted()
        transport = self.transport(
            create_exc=RpcError('runtime_eof: outcome unknown; reconcile'))
        outcome = self.sync(transport)
        self.assertTrue(outcome['launches'][0]['blocked'])
        state = self.state(ref)
        self.assertEqual(state['stage'], 'blocked')
        self.assertEqual(state['detail']['launch']['phase'],
                         'create-unknown')
        # The create actually landed host-side: the next claim observes the
        # deterministic handle read-only and sends once under the original id.
        worktree_id = state['request']['worktree'][3:]
        handle = delivery_launch._expected_handle(
            'local', worktree_id, state['detail']['launch']['opKey'])
        transport2 = self.transport()
        transport2.created[handle] = worktree_id
        claim_at = state['nextCheckAt']
        self.wall_now = claim_at
        with mock.patch.object(delivery_launch, '_gh', self.fake_gh()):
            instance = self.round(transport2)
            instance._sync_delivery_queue()
        outcome2 = instance.report.get('deliveryQueueSync') or {}
        self.assertEqual(outcome2['launches'][0].get('reconciled'),
                         'create-adopted')
        self.assertEqual(self.state(ref)['stage'], 'verifying')
        self.assertFalse([c for c in transport2.calls
                          if c['method'] == 'terminal.create'])
        sends = [c for c in transport2.calls
                 if c['method'] == 'terminal.send']
        self.assertEqual(len(sends), 1)
        self.assertEqual(sends[0]['orchestrationRequestId'],
                         state['detail']['launch']['opKey'] + ':send')


if __name__ == '__main__':
    unittest.main()
