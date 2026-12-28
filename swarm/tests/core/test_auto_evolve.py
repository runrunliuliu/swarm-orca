"""Deterministic auto_evolve tool tests; no Orca process, CLI or Agent starts."""
import copy
import importlib.util
import io
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

SCRIPTS = Path(__file__).resolve().parents[2] / 'skills' / 'auto-evolve' / 'scripts'
sys.path.insert(0, str(SCRIPTS))
try:
    spec = importlib.util.spec_from_file_location('auto_evolve_rpc', SCRIPTS / 'rpc.py')
    rpc = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(rpc)
finally:
    sys.path.remove(str(SCRIPTS))
from rpc_transport import RpcError, call

import auto_evolve_lifecycle as lifecycle


def request():
    return {
        'repo': 'id:repo-test', 'name': 'issue-123-example', 'baseBranch': 'a' * 40,
        'linkedIssue': 123,
        'linkedWorkItem': {'provider': 'github', 'type': 'issue', 'number': 123,
                           'title': 'Example', 'url': 'https://github.com/example/project/issues/123',
                           'repoId': 'repo-test'},
        'linkedTaskSourceContext': {'kind': 'task-source', 'provider': 'github',
                                   'hostId': 'local', 'projectId': 'project-test', 'repoId': 'repo-test',
                                   'providerIdentity': {'provider': 'github', 'host': 'github.com',
                                                        'owner': 'example', 'repo': 'project'}},
        'startupAgent': 'pi', 'startupPrompt': 'Bounded fixture only',
        'noParent': True, 'setupDecision': 'skip', 'activate': False,
        'clientMutationId': 'fixture-intent-1',
    }


def args(root, execute=False):
    return SimpleNamespace(method='worktree.create', metadata='/not/read/in/preview',
                           runtime_id='runtime-test', timeout=1, execute=execute,
                           state_dir=str(root / 'intents'))


def receipt(agent='pi', handle='term-agent-1'):
    """A create result that proves the requested agent owns the first terminal."""
    return {'ok': True, 'result': {
        'worktree': {'id': 'repo-test::/workspace/issue-123-example',
                     'path': '/workspace/issue-123-example',
                     'branch': 'issue-123-example', 'head': 'a' * 40,
                     'createdWithAgent': agent},
        'startupTerminal': {'spawned': True, 'handle': handle},
        'agentTerminalHandle': handle}}


def attempt_dir(root, params):
    """Per-attemptId immutable evidence directory (issue #565)."""
    ref = lifecycle.attempt_ref(params)
    return (Path(root) / 'ledger' / 'tasks' / ref['taskKey']
            / 'attempts' / ref['attemptId'])


def recommendation_decision():
    row = dict(candidateId='a', eligible=True, agent='pi', profile='default',
               modelId='model', poolId='pool')
    return {'ok': True, 'result': {
        'mode': 'auto', 'selectedCandidateId': 'a', 'rankedCandidates': [row],
        'poolSnapshots': {'pool': {
            'poolId': 'pool', 'observedAt': 1000, 'source': 'live_quota',
            'isStale': False, 'activeInFlight': 0,
            'primaryWindow': {'usedPercent': 50, 'windowMinutes': 300,
                              'resetsAt': 1_000_000, 'observedAt': 1000},
            'secondaryWindow': None}}}}


class AutoEvolvePolicyTests(unittest.TestCase):
    def test_skill_name_and_relative_links(self):
        import re
        skill = SCRIPTS.parent / 'SKILL.md'
        text = skill.read_text()
        name = re.search(r'^name: (.+)$', text, re.M).group(1)
        self.assertEqual(name, skill.parent.name)
        self.assertRegex(name, r'^[a-z0-9]+(?:-[a-z0-9]+)*$')
        for document in (skill, skill.parent / 'references' / 'rpc.md'):
            for target in re.findall(r'\]\(([^)]+)\)', document.read_text()):
                self.assertTrue((document.parent / target.split('#')[0]).exists(), target)

    def test_preview_has_no_io(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            transport = Mock(side_effect=AssertionError('network in preview'))
            output = rpc.invoke(args(root), request(), transport)
            self.assertEqual(output['mode'], 'preview')
            self.assertIs(output['sent'], False)
            self.assertEqual(list(root.iterdir()), [])
            transport.assert_not_called()

    def test_refill_requires_unique_complete_authorized_recommendation_before_intent(self):
        row = dict(candidateId='a', eligible=True, agent='pi', profile='default',
                   modelId='model', poolId='pool')
        for rows in ([], [row, row], [dict(row, modelId=None)], [dict(row, agent='other')]):
            with self.subTest(rows=rows), tempfile.TemporaryDirectory() as folder:
                a = args(Path(folder), True)
                a.auto_refill, a.status_timeout = True, 1
                send = Mock(return_value={'ok': True, 'result': {
                    'mode': 'auto', 'selectedCandidateId': 'a', 'rankedCandidates': rows}})
                result = rpc.invoke(a, request(), send)
                self.assertEqual(result['mode'], 'preview')
                self.assertFalse(Path(a.state_dir).exists())
                self.assertEqual(send.call_count, 1)

    def test_refill_binds_mutation_and_requires_host_identity_after_create(self):
        row = dict(candidateId='a', eligible=True, agent='pi', profile='default',
                   modelId='model', poolId='pool')
        for status in ('verified', 'mismatch', 'unverified'):
            with self.subTest(status=status), tempfile.TemporaryDirectory() as folder:
                a, params = args(Path(folder), True), request()
                a.auto_refill, a.status_timeout = True, 1
                outcome = {'ok': True, 'result': {'status': status, 'poolId': 'pool'}}
                send = Mock(side_effect=[{'ok': True, 'result': {
                    'mode': 'auto', 'selectedCandidateId': 'a', 'rankedCandidates': [row]}},
                    receipt(), outcome])
                response = rpc.invoke(a, params, send)
                if status == 'verified':
                    self.assertEqual(rpc.verify_refill(a, params, response, send), outcome['result'])
                else:
                    with self.assertRaisesRegex(RpcError, 'identity_not_verified'):
                        rpc.verify_refill(a, params, response, send)
                self.assertEqual([call.args[2:4] for call in send.call_args_list], [
                    ('agent.quota.recommend', {'mode': 'auto', 'clientMutationId': params['clientMutationId']}),
                    ('worktree.create', dict(params, launchSource='auto_evolve')),
                    ('agent.quota.launchOutcome', {'terminalHandle': 'term-agent-1'})])
                self.assertEqual(json.loads(
                    (attempt_dir(a.state_dir, params) / 'identity.json')
                    .read_text()), outcome)

    def test_unknown_and_other_mutation_methods_denied(self):
        for method in ('terminal.create', 'terminal.send', 'repo.update', 'github.updateIssue', 'bogus'):
            with self.subTest(method=method), self.assertRaises(RpcError):
                rpc.validate(method, {})

    def test_read_does_not_create_intent(self):
        with tempfile.TemporaryDirectory() as folder:
            a = args(Path(folder))
            a.method = 'status.get'
            transport = Mock(return_value={'ok': True, 'result': {}})
            rpc.invoke(a, {}, transport)
            transport.assert_called_once()
            self.assertEqual(list(Path(folder).iterdir()), [])
            a.execute = True
            with self.assertRaises(RpcError):
                rpc.invoke(a, {}, transport)
            self.assertEqual(transport.call_count, 1)

    def test_unsafe_or_incomplete_create_denied(self):
        changes = [('repo', 'current'), ('repo', 'id:r::/checkout'), ('baseBranch', 'origin/main'),
                   ('name', '../escape'), ('linkedIssue', True), ('linkedIssue', 0),
                   ('startupPrompt', ''), ('noParent', False), ('setupDecision', 'run'),
                   ('activate', True), ('clientMutationId', 'x' * 129),
                   ('startupCommand', 'sh -c danger'), ('startupDraft', 'not submitted')]
        for key, value in changes:
            with self.subTest(key=key, value=value), self.assertRaises(RpcError):
                params = request()
                params[key] = value
                rpc.validate('worktree.create', params)

    def test_issue_and_host_must_match(self):
        changes = [('linkedWorkItem', 'number', 124), ('linkedWorkItem', 'repoId', 'other'),
                   ('linkedWorkItem', 'url', 'https://github.com/other/project/issues/123'),
                   ('linkedTaskSourceContext', 'hostId', 'runtime:other'),
                   ('linkedTaskSourceContext', 'repoId', 'other'),
                   ('linkedTaskSourceContext', 'providerIdentity', None)]
        for field, key, value in changes:
            with self.subTest(field=field, key=key), self.assertRaises(RpcError):
                params = request()
                params[field][key] = value
                rpc.validate('worktree.create', params)

    def test_sparse_requires_task_mode_and_required_paths(self):
        params = request()
        for sparse in ({'directories': ['swarm/skills']},
                       {'mode': 'task-workspace-v1', 'directories': ['swarm/skills'], 'requiredPaths': []}):
            params['sparseCheckout'] = sparse
            with self.assertRaises(RpcError):
                rpc.validate('worktree.create', params)
        params['sparseCheckout'] = {'mode': 'task-workspace-v1', 'directories': ['swarm/skills'],
                                    'requiredPaths': ['AGENTS.md']}
        rpc.validate('worktree.create', params)

    def test_intent_precedes_send_and_duplicate_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = args(Path(folder), True), request()
            directory = attempt_dir(a.state_dir, params)

            def transport(*unused):
                intent = json.loads((directory / 'intent.json').read_text())
                self.assertEqual(intent['params'], params)
                self.assertEqual(intent['attemptId'], params['clientMutationId'])
                self.assertEqual((directory / 'intent.json').stat().st_mode & 0o777,
                                 0o600)
                return receipt()

            send = Mock(side_effect=transport)
            rpc.invoke(a, params, send)
            self.assertTrue((directory / 'response.json').exists())
            params['clientMutationId'] = 'new-key-does-not-bypass'
            a.runtime_id = 'restarted-runtime'
            second = rpc.invoke(a, params, send)
            self.assertEqual(second['mode'], 'preview')
            self.assertEqual(second['reason'], 'active_claim_held')
            self.assertEqual(second['detail']['code'], 'claim_held')
            send.assert_called_once()

    def test_task_key_matches_the_intent_key(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = args(Path(folder)), request()
            identity = params['linkedTaskSourceContext']['providerIdentity']
            self.assertEqual(
                lifecycle.task_key(params['repo'], identity, params['linkedIssue']),
                rpc.intent_path(a.state_dir, a.runtime_id, params).stem)

    def test_ledger_unavailable_prevents_send(self):
        with tempfile.TemporaryDirectory() as folder:
            a = args(Path(folder), True)
            send = Mock()
            with patch.object(rpc, 'lifecycle_module',
                              side_effect=RpcError('ledger_unavailable: fixture')):
                with self.assertRaisesRegex(RpcError, 'ledger_unavailable'):
                    rpc.invoke(a, request(), send)
            send.assert_not_called()
            self.assertFalse(rpc.intent_path(a.state_dir, a.runtime_id, request()).exists())

    def test_ledger_unavailable_stops_the_refill_read(self):
        with tempfile.TemporaryDirectory() as folder:
            a = args(Path(folder), True)
            a.auto_refill = True
            send = Mock()
            with patch.object(rpc, 'lifecycle_module',
                              side_effect=RpcError('ledger_unavailable: fixture')):
                with self.assertRaisesRegex(RpcError, 'ledger_unavailable'):
                    rpc.invoke(a, request(), send)
            send.assert_not_called()

    def test_scheduler_terminal_without_retry_refuses_parallel_send(self):
        import auto_evolve_scheduler as scheduler_mod
        import sqlite3
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / 'intents'
            root.mkdir(mode=0o700)
            identity = request()['linkedTaskSourceContext']['providerIdentity']
            store = scheduler_mod.open_store(root, clock=lambda: 1000)
            store.authorize(repo='id:repo-test', provider_identity=identity,
                            runtime_id='runtime-test', deadline_at=10_000_000)
            key = lifecycle.task_key('id:repo-test', identity, 123)
            sched_request = dict(repo='id:repo-test', providerIdentity=identity,
                                 runtimeId='runtime-test', issue=123,
                                 poolId='pool', attemptId='sched-old')
            store.reserve(attempt_id='sched-old', request=sched_request,
                          issue=123, task_key=key, pool_id='pool')
            store.start('sched-old')
            store.settle('sched-old', 'Unconfirmed', reason='lost_receipt')
            store.settle('sched-old', 'Reconciling')
            store.settle('sched-old', 'Cancelled', reason='gone',
                         evidence={'proof': 'audit'}, termination='exited')
            ref = lifecycle.attempt_ref(request())
            with self.assertRaisesRegex(RpcError, 'retry_not_allowed'):
                rpc._refuse_active_scheduler_generation(root, ref)
            # Retry permission on the same terminal row lifts the refusal.
            with sqlite3.connect(store.path) as connection:
                connection.execute(
                    'UPDATE attempts SET allow_auto_retry = 1 '
                    "WHERE attempt_id = 'sched-old'")
            rpc._refuse_active_scheduler_generation(root, ref)

    def test_agent_not_started_is_recorded_as_unconfirmed(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = args(Path(folder), True), request()
            with self.assertRaises(rpc.AgentNotStarted):
                rpc.invoke(a, params, Mock(return_value=receipt(agent='codex')))
            ref = lifecycle.attempt_ref(params)
            attempt = lifecycle.read_attempts(Path(a.state_dir), ref['taskKey'])[0]
            self.assertEqual(attempt['state'], 'Unconfirmed')
            self.assertEqual(attempt['failure']['code'], 'agent_not_started')
            self.assertEqual(attempt['occupancy']['issueClaim'], 'held')
            self.assertEqual(attempt['worktree']['worktreeId'],
                             'repo-test::/workspace/issue-123-example')
            self.assertEqual(attempt['worktree']['terminalHandle'], 'term-agent-1')

    def test_worktree_record_failure_keeps_the_agent_verdict(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = args(Path(folder), True), request()
            with patch.object(lifecycle, 'record_worktree', side_effect=OSError('fixture')):
                with self.assertRaises(rpc.AgentNotStarted):
                    rpc.invoke(a, params, Mock(return_value=receipt(agent='codex')))
            ref = lifecycle.attempt_ref(params)
            attempt = lifecycle.read_attempts(Path(a.state_dir), ref['taskKey'])[0]
            self.assertEqual(attempt['state'], 'Unconfirmed')
            self.assertEqual(attempt['failure']['code'], 'agent_not_started')

    def test_delivery_and_identity_advance_the_attempt(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = args(Path(folder), True), request()
            a.auto_refill, a.status_timeout = True, 1
            send = Mock(side_effect=[recommendation_decision(), receipt()])
            result = rpc.invoke(a, params, send)
            self.assertEqual(result['lifecycle']['state'], 'Starting')
            ref = lifecycle.attempt_ref(params)
            opening = lifecycle.read_attempts(Path(a.state_dir), ref['taskKey'])[0]
            self.assertEqual(opening['state'], 'Starting')
            self.assertEqual(opening['quota']['opening']['poolId'], 'pool')
            self.assertEqual(opening['quota']['opening']['windows'][0]['windowMinutes'], 300)
            self.assertEqual(opening['worktree']['worktreeId'],
                             'repo-test::/workspace/issue-123-example')
            self.assertEqual(opening['worktree']['path'], '/workspace/issue-123-example')
            self.assertEqual(opening['worktree']['branch'], 'issue-123-example')
            self.assertEqual(opening['worktree']['head'], 'a' * 40)
            self.assertEqual(opening['worktree']['terminalHandle'], 'term-agent-1')
            self.assertIsNone(rpc.record_delivery(a, params, {
                'verdict': 'development_started', 'evidence': {'reason': 'turn-observed'}}))
            outcome = {'ok': True, 'result': {'status': 'verified', 'poolId': 'pool'}}
            rpc.verify_refill(a, params, result, Mock(return_value=outcome))
            attempt = lifecycle.read_attempts(Path(a.state_dir), ref['taskKey'])[0]
            self.assertEqual(attempt['state'], 'Running')
            self.assertEqual(attempt['identity']['status'], 'verified')
            self.assertEqual(attempt['recommendation']['poolId'], 'pool')

    def test_verified_identity_with_another_pool_is_unconfirmed(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = args(Path(folder), True), request()
            a.auto_refill, a.status_timeout = True, 1
            result = rpc.invoke(a, params, Mock(side_effect=[
                recommendation_decision(), receipt()]))
            outcome = {'ok': True, 'result': {'status': 'verified', 'poolId': 'other'}}
            with self.assertRaisesRegex(RpcError, 'identity_not_verified'):
                rpc.verify_refill(a, params, result, Mock(return_value=outcome))
            ref = lifecycle.attempt_ref(params)
            attempt = lifecycle.read_attempts(Path(a.state_dir), ref['taskKey'])[0]
            self.assertEqual(attempt['state'], 'Unconfirmed')
            self.assertEqual(attempt['failure']['code'], 'identity_mismatch')
            self.assertIn('pool', attempt['failure']['detail'])

    def test_launch_unconfirmed_is_recorded_before_the_error(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = args(Path(folder), True), request()
            rpc.invoke(a, params, Mock(return_value=receipt()))
            self.assertIsNone(rpc.mark_unconfirmed(a, params, 'launch_unconfirmed',
                                                   'no-turn-observed'))
            ref = lifecycle.attempt_ref(params)
            attempt = lifecycle.read_attempts(Path(a.state_dir), ref['taskKey'])[0]
            self.assertEqual(attempt['state'], 'Unconfirmed')
            self.assertEqual(attempt['failure']['code'], 'launch_unconfirmed')

    def test_identity_mismatch_is_recorded_before_verify_refill_raises(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = args(Path(folder), True), request()
            a.auto_refill, a.status_timeout = True, 1
            result = rpc.invoke(a, params, Mock(side_effect=[
                recommendation_decision(), receipt()]))
            outcome = {'ok': True, 'result': {'status': 'mismatch', 'expectedPoolId': 'pool',
                                              'observedPoolId': 'other'}}
            with self.assertRaisesRegex(RpcError, 'identity_not_verified'):
                rpc.verify_refill(a, params, result, Mock(return_value=outcome))
            ref = lifecycle.attempt_ref(params)
            attempt = lifecycle.read_attempts(Path(a.state_dir), ref['taskKey'])[0]
            self.assertEqual(attempt['state'], 'Unconfirmed')
            self.assertEqual(attempt['failure']['code'], 'identity_mismatch')
            self.assertEqual(attempt['occupancy']['issueClaim'], 'held')

    def pending_clock(self):
        now = [0.0]
        sleeps = []

        def sleep(seconds):
            sleeps.append(seconds)
            now[0] += seconds

        return lambda: now[0], sleep, sleeps

    def pending_verify(self, folder, *outcomes, window=10, poll=2, status_timeout=1):
        a, params = args(Path(folder), True), request()
        a.auto_refill, a.status_timeout = True, status_timeout
        a.identity_timeout, a.delivery_poll = window, poll
        result = rpc.invoke(a, params, Mock(side_effect=[
            recommendation_decision(), receipt()]))
        rpc.record_delivery(a, params, {'verdict': 'development_started'})
        send = Mock(side_effect=list(outcomes)) if len(outcomes) > 1 \
            else Mock(return_value=outcomes[0])
        clock, sleep, sleeps = self.pending_clock()
        attempt = lambda: lifecycle.read_attempts(
            Path(a.state_dir), lifecycle.attempt_ref(params)['taskKey'])[0]
        return a, params, result, send, clock, sleep, sleeps, attempt

    def test_pending_identity_is_polled_until_a_terminal_verdict(self):
        pending = {'ok': True, 'result': {'status': 'pending'}}
        verified = {'ok': True, 'result': {'status': 'verified', 'poolId': 'pool'}}
        with tempfile.TemporaryDirectory() as folder:
            a, params, result, send, clock, sleep, sleeps, attempt = self.pending_verify(
                folder, pending, pending, verified)
            identity = rpc.verify_refill(a, params, result, send, clock=clock, sleep=sleep)
            self.assertEqual(identity, verified['result'])
            self.assertEqual(send.call_count, 3)
            self.assertEqual(sleeps, [2, 2])
            # Only the terminal verdict is recorded; pending polls leave no trace.
            self.assertEqual(json.loads(
                (attempt_dir(a.state_dir, params) / 'identity.json')
                .read_text()), verified)
            self.assertEqual(attempt()['state'], 'Running')

    def test_pending_then_mismatch_fails_once_without_more_polling(self):
        pending = {'ok': True, 'result': {'status': 'pending'}}
        mismatch = {'ok': True, 'result': {'status': 'mismatch',
                                           'expectedPoolId': 'pool',
                                           'observedPoolId': 'other'}}
        with tempfile.TemporaryDirectory() as folder:
            a, params, result, send, clock, sleep, _, attempt = self.pending_verify(
                folder, pending, mismatch)
            with self.assertRaisesRegex(RpcError, 'identity_not_verified'):
                rpc.verify_refill(a, params, result, send, clock=clock, sleep=sleep)
            self.assertEqual(send.call_count, 2)
            self.assertEqual(attempt()['state'], 'Unconfirmed')
            self.assertEqual(attempt()['failure']['code'], 'identity_mismatch')

    def test_pending_past_the_window_is_unconfirmed_with_the_pending_record(self):
        pending = {'ok': True, 'result': {'status': 'pending'}}
        with tempfile.TemporaryDirectory() as folder:
            a, params, result, send, clock, sleep, sleeps, attempt = self.pending_verify(
                folder, pending, window=5, poll=2, status_timeout=4)
            with self.assertRaisesRegex(RpcError, 'identity_not_verified'):
                rpc.verify_refill(a, params, result, send, clock=clock, sleep=sleep)
            # The window bounds both retry starts and each read's timeout.
            self.assertEqual(sleeps, [2, 2, 1])
            self.assertEqual([call.args[4] for call in send.call_args_list], [4, 3, 1])
            self.assertEqual(attempt()['state'], 'Unconfirmed')
            self.assertEqual(attempt()['failure']['code'], 'identity_unverified')
            self.assertEqual(attempt()['identity']['status'], 'pending')
            self.assertEqual(attempt()['occupancy']['issueClaim'], 'held')

    def test_unwritable_intent_stops_before_network(self):
        with tempfile.TemporaryDirectory() as folder:
            a = args(Path(folder), True)
            send = Mock()
            with patch.object(lifecycle, '_write_new',
                              side_effect=OSError('fixture fsync failure')):
                with self.assertRaises(OSError):
                    rpc.invoke(a, request(), send)
            send.assert_not_called()

    def test_directory_hierarchy_is_synced_before_sending(self):
        with tempfile.TemporaryDirectory() as folder:
            a = args(Path(folder) / 'new-parent' / 'new-child', True)
            root = Path(a.state_dir).resolve()
            params = request()
            events = []

            def transport(*unused):
                events.append(('send', None))
                return receipt()

            with patch.object(rpc, 'sync_directory', side_effect=lambda p: events.append(('sync', p))):
                rpc.invoke(a, params, transport)
            before_send = events[:events.index(('send', None))]
            self.assertEqual(before_send, [('sync', p) for p in (root, *root.parents)])
            self.assertTrue((attempt_dir(a.state_dir, params) / 'response.json').exists())

    def test_parent_sync_failure_blocks_even_if_directory_already_exists(self):
        for exists in (False, True):
            with self.subTest(exists=exists), tempfile.TemporaryDirectory() as folder:
                a = args(Path(folder) / 'parent', True)
                root = Path(a.state_dir).resolve()
                if exists:
                    root.mkdir(parents=True)
                send = Mock()

                def fail_on_parent(path):
                    if path == root.parent:
                        raise OSError('parent persistence failed')

                with patch.object(rpc, 'sync_directory', side_effect=fail_on_parent):
                    with self.assertRaisesRegex(OSError, 'parent persistence failed'):
                        rpc.invoke(a, request(), send)
                send.assert_not_called()
                self.assertEqual(list(root.iterdir()), [])

    def test_actual_parent_fsync_failure_prevents_transport(self):
        with tempfile.TemporaryDirectory() as folder:
            a = args(Path(folder), True)
            parent = Path(folder).stat()
            real_fsync = rpc.os.fsync
            send = Mock(return_value={'ok': True, 'result': {}})

            def fail_parent_fd(fd):
                info = rpc.os.fstat(fd)
                if (info.st_dev, info.st_ino) == (parent.st_dev, parent.st_ino):
                    raise OSError('ancestor fsync refused')
                return real_fsync(fd)

            with patch.object(rpc.os, 'fsync', side_effect=fail_parent_fd):
                with self.assertRaisesRegex(OSError, 'ancestor fsync refused'):
                    rpc.invoke(a, request(), send)
            send.assert_not_called()

    def test_directory_sync_closes_fd_on_failure(self):
        with patch.object(rpc.os, 'open', return_value=99), \
                patch.object(rpc.os, 'fsync', side_effect=OSError('sync failed')), \
                patch.object(rpc.os, 'close') as close:
            with self.assertRaises(OSError):
                rpc.sync_directory(Path('/fixture'))
            close.assert_called_once_with(99)

    def test_symlink_state_root_syncs_canonical_ancestors(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            target = base / 'real'
            target.mkdir()
            link = base / 'alias'
            link.symlink_to(target, target_is_directory=True)
            a = args(base, True)
            a.state_dir = str(link / 'intents')
            with patch.object(rpc, 'sync_directory') as sync:
                rpc.invoke(a, request(), Mock(return_value=receipt()))
            self.assertEqual(sync.call_args_list[0].args[0], (target / 'intents').resolve())
            self.assertNotIn(link, [c.args[0] for c in sync.call_args_list])

    def test_unknown_result_retains_intent_without_retry(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = args(Path(folder), True), request()
            send = Mock(side_effect=TimeoutError('fixture timeout'))
            with self.assertRaises(TimeoutError):
                rpc.invoke(a, params, send)
            directory = attempt_dir(a.state_dir, params)
            self.assertTrue((directory / 'intent.json').exists())
            self.assertFalse((directory / 'response.json').exists())
            ref = lifecycle.attempt_ref(params)
            attempt = lifecycle.read_attempts(Path(a.state_dir), ref['taskKey'])[0]
            self.assertEqual(attempt['state'], 'Unconfirmed')
            self.assertEqual(attempt['failure']['code'], 'launch_outcome_unknown')
            self.assertEqual(attempt['occupancy']['issueClaim'], 'held')
            second = rpc.invoke(a, params, send)
            self.assertEqual(second['mode'], 'preview')
            self.assertEqual(second['reason'], 'active_claim_held')
            send.assert_called_once()

    def test_native_failure_is_recorded_not_retried(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = args(Path(folder), True), request()
            failure = {'ok': False, 'error': {'code': 'access_denied'}}
            send = Mock(return_value=failure)
            self.assertEqual(rpc.invoke(a, params, send), failure)
            self.assertEqual(json.loads(
                (attempt_dir(a.state_dir, params) / 'response.json')
                .read_text()), failure)
            ref = lifecycle.attempt_ref(params)
            attempt = lifecycle.read_attempts(Path(a.state_dir), ref['taskKey'])[0]
            self.assertEqual(attempt['state'], 'Unconfirmed')
            self.assertEqual(attempt['failure']['code'], 'workspace_create_failed')
            self.assertIsNone(attempt['worktree'])
            send.assert_called_once()

    def test_concurrent_intent_has_one_winner(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = args(Path(folder), True), request()
            barrier = threading.Barrier(2)
            outcomes = []
            send = Mock(return_value=receipt())

            def attempt():
                barrier.wait()
                try:
                    result = rpc.invoke(a, copy.deepcopy(params), send)
                    outcomes.append('sent' if result.get('sent') is not False
                                    and result.get('mode') != 'preview' else 'blocked')
                except (FileExistsError, rpc.RpcError):
                    outcomes.append('blocked')

            threads = [threading.Thread(target=attempt) for _ in range(2)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(3)
                self.assertFalse(thread.is_alive())
            self.assertCountEqual(outcomes, ['sent', 'blocked'])
            send.assert_called_once()


SKILL_DIR = SCRIPTS.parent


class AutoEvolveExplicitCandidateTests(unittest.TestCase):
    """AE-15: explicit Profile/Model travels recommend -> create -> outcome."""

    CANDIDATE = {'candidateId': 'a', 'agent': 'pi', 'profile': 'default',
                 'modelId': 'model', 'poolId': 'pool'}
    OTHER = {'candidateId': 'b', 'agent': 'pi', 'profile': 'other',
             'modelId': 'model-x', 'poolId': 'pool'}

    def explicit_params(self):
        params = request()
        params['autoEvolveCandidate'] = dict(self.CANDIDATE)
        return params

    def explicit_decision(self, candidate=None, selected='a', rows=None):
        decision = recommendation_decision()
        result = decision['result']
        result['autoEvolveCandidate'] = dict(self.CANDIDATE if candidate is None else candidate)
        result['selectedCandidateId'] = selected
        if rows is not None:
            result['rankedCandidates'] = rows
        return decision

    def explicit_receipt(self, launch_receipt=None):
        response = receipt()
        if launch_receipt is not False:
            response['result']['launchReceipt'] = dict(
                self.CANDIDATE if launch_receipt is None else launch_receipt)
        return response

    def refill_args(self, folder):
        a = args(Path(folder), True)
        a.auto_refill, a.status_timeout = True, 1
        return a

    def manual_args(self, folder):
        """A one-shot launch: no --auto-refill, only an explicit candidate."""
        a = args(Path(folder), True)
        a.status_timeout = 1
        return a

    def attempt(self, a, params):
        ref = lifecycle.attempt_ref(params)
        return lifecycle.read_attempts(Path(a.state_dir), ref['taskKey'])[0]

    def verified_outcome(self, candidate=None):
        return {'ok': True, 'result': {'status': 'verified',
                                       **dict(self.CANDIDATE if candidate is None
                                              else candidate)}}

    def test_explicit_path_sends_candidate_and_verifies_identity(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = self.refill_args(folder), self.explicit_params()
            send = Mock(side_effect=[self.explicit_decision(), self.explicit_receipt()])
            result = rpc.invoke(a, params, send)
            self.assertIs(result['explicitCandidate'], True)
            self.assertEqual(result['recommendation'], self.CANDIDATE)
            recommend_params = send.call_args_list[0].args[3]
            self.assertEqual(recommend_params['autoEvolveCandidate'], self.CANDIDATE)
            self.assertEqual(recommend_params['clientMutationId'],
                             params['clientMutationId'])
            create_params = send.call_args_list[1].args[3]
            self.assertEqual(create_params['autoEvolveCandidate'], self.CANDIDATE)
            self.assertEqual(create_params['launchSource'], 'auto_evolve')
            self.assertNotIn('launchSource', params)
            rpc.record_delivery(a, params, {'verdict': 'development_started'})
            outcome = {'ok': True, 'result': {'status': 'verified', 'poolId': 'pool',
                                              **self.CANDIDATE}}
            verified = rpc.verify_refill(a, params, result, Mock(return_value=outcome))
            self.assertEqual(verified['profile'], 'default')
            ref = lifecycle.attempt_ref(params)
            attempt = lifecycle.read_attempts(Path(a.state_dir), ref['taskKey'])[0]
            self.assertEqual(attempt['state'], 'Running')
            self.assertIs(attempt.get('explicitCandidate'), True)

    def test_explicit_old_host_without_echo_is_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = self.refill_args(folder), self.explicit_params()
            send = Mock(return_value=recommendation_decision())
            with self.assertRaisesRegex(RpcError, 'explicit_candidate_unsupported'):
                rpc.invoke(a, params, send)
            self.assertEqual(send.call_count, 1)
            self.assertFalse(Path(a.state_dir).exists())

    def test_explicit_echo_mismatch_is_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = self.refill_args(folder), self.explicit_params()
            send = Mock(return_value=self.explicit_decision(candidate=self.OTHER))
            with self.assertRaisesRegex(RpcError, 'explicit_candidate_mismatch'):
                rpc.invoke(a, params, send)
            self.assertEqual(send.call_count, 1)

    def test_explicit_candidate_not_selected_is_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = self.refill_args(folder), self.explicit_params()
            send = Mock(return_value=self.explicit_decision(selected='b'))
            with self.assertRaisesRegex(RpcError, 'explicit_candidate_not_selected'):
                rpc.invoke(a, params, send)

    def test_explicit_selected_row_field_mismatch_is_refused(self):
        row = dict(self.CANDIDATE, eligible=True, profile='other')
        with tempfile.TemporaryDirectory() as folder:
            a, params = self.refill_args(folder), self.explicit_params()
            send = Mock(return_value=self.explicit_decision(rows=[row]))
            with self.assertRaisesRegex(RpcError, 'explicit_candidate_mismatch'):
                rpc.invoke(a, params, send)

    def test_explicit_ineligible_row_is_refused(self):
        row = dict(self.CANDIDATE, eligible=False)
        with tempfile.TemporaryDirectory() as folder:
            a, params = self.refill_args(folder), self.explicit_params()
            send = Mock(return_value=self.explicit_decision(rows=[row]))
            with self.assertRaisesRegex(RpcError, 'explicit_candidate_not_admitted'):
                rpc.invoke(a, params, send)

    def test_launch_receipt_must_echo_the_candidate(self):
        for receipt_value, code in ((False, 'launch_receipt_missing'),
                                    (self.OTHER, 'launch_receipt_mismatch'),
                                    ({'candidateId': 'a'}, 'launch_receipt_invalid')):
            with self.subTest(code=code), tempfile.TemporaryDirectory() as folder:
                a, params = self.refill_args(folder), self.explicit_params()
                send = Mock(side_effect=[self.explicit_decision(),
                                         self.explicit_receipt(receipt_value)])
                with self.assertRaises(rpc.LaunchReceiptMismatch) as caught:
                    rpc.invoke(a, params, send)
                self.assertEqual(str(caught.exception), code)
                ref = lifecycle.attempt_ref(params)
                attempt = lifecycle.read_attempts(Path(a.state_dir), ref['taskKey'])[0]
                self.assertEqual(attempt['state'], 'Unconfirmed')
                self.assertEqual(attempt['failure']['code'], 'launch_receipt_mismatch')

    def test_explicit_identity_requires_all_five_fields(self):
        with tempfile.TemporaryDirectory() as folder:
            a, params = self.refill_args(folder), self.explicit_params()
            result = rpc.invoke(a, params, Mock(side_effect=[
                self.explicit_decision(), self.explicit_receipt()]))
            partial = {'ok': True, 'result': {'status': 'verified', 'poolId': 'pool'}}
            with self.assertRaisesRegex(RpcError, 'auto_launch_identity_not_verified'):
                rpc.verify_refill(a, params, result, Mock(return_value=partial))
            ref = lifecycle.attempt_ref(params)
            attempt = lifecycle.read_attempts(Path(a.state_dir), ref['taskKey'])[0]
            self.assertEqual(attempt['state'], 'Unconfirmed')
            self.assertEqual(attempt['failure']['code'], 'identity_mismatch')

    def test_candidate_file_must_agree_and_runs_without_refill(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            a, params = self.manual_args(folder), self.explicit_params()
            send = Mock()
            filed = root / 'candidate.json'
            filed.write_text(json.dumps(self.OTHER))
            a.candidate_file = str(filed)
            with self.assertRaisesRegex(RpcError, 'candidate_conflict'):
                rpc.invoke(a, params, send)
            send.assert_not_called()
            # The file alone pins the model too: no --auto-refill is needed for
            # a one-shot launch, and the same three-stage chain still runs.
            filed.write_text(json.dumps(self.CANDIDATE))
            params.pop('autoEvolveCandidate')
            result = rpc.invoke(a, params, Mock(side_effect=[
                self.explicit_decision(), self.explicit_receipt()]))
            self.assertIs(result['explicitCandidate'], True)
            self.assertEqual(result['recommendation'], self.CANDIDATE)

    def test_candidate_is_only_for_create(self):
        with tempfile.TemporaryDirectory() as folder:
            a = args(Path(folder))
            a.method = 'status.get'
            with self.assertRaisesRegex(RpcError, 'candidate_requires_create'):
                rpc.invoke(a, {'autoEvolveCandidate': dict(self.CANDIDATE)}, Mock())

    def test_manual_explicit_candidate_runs_the_full_chain(self):
        """A one-shot launch pins the recommended model without --auto-refill."""
        with tempfile.TemporaryDirectory() as folder:
            a, params = self.manual_args(folder), self.explicit_params()
            send = Mock(side_effect=[self.explicit_decision(), self.explicit_receipt()])
            result = rpc.invoke(a, params, send)
            self.assertIs(result['explicitCandidate'], True)
            self.assertEqual([call.args[2] for call in send.call_args_list],
                             ['agent.quota.recommend', 'worktree.create'])
            self.assertEqual(send.call_args_list[0].args[3]['autoEvolveCandidate'],
                             self.CANDIDATE)
            create_params = send.call_args_list[1].args[3]
            self.assertEqual(create_params['autoEvolveCandidate'], self.CANDIDATE)
            self.assertEqual(create_params['launchSource'], 'auto_evolve')
            opening = self.attempt(a, params)
            self.assertEqual(opening['origin'], 'manual')
            self.assertIs(opening['explicitCandidate'], True)
            self.assertEqual(opening['state'], 'Starting')
            # Delivery lands before the identity read; the attempt must keep
            # waiting instead of settling Running without the identity.
            rpc.record_delivery(a, params, {'verdict': 'development_started'})
            self.assertEqual(self.attempt(a, params)['state'], 'Starting')
            verified = rpc.verify_refill(a, params, result, Mock(
                return_value=self.verified_outcome()))
            self.assertEqual(verified['modelId'], 'model')
            attempt = self.attempt(a, params)
            self.assertEqual(attempt['state'], 'Running')
            self.assertEqual(attempt['origin'], 'manual')
            self.assertIs(attempt['explicitCandidate'], True)

    def test_manual_explicit_candidate_never_falls_back_to_a_bare_agent(self):
        refused = (
            ('explicit_candidate_unsupported', recommendation_decision()),
            ('explicit_candidate_not_selected', self.explicit_decision(selected='b')),
            ('explicit_candidate_not_admitted',
             self.explicit_decision(rows=[dict(self.CANDIDATE, eligible=False)])),
            ('explicit_candidate_mismatch',
             self.explicit_decision(rows=[dict(self.CANDIDATE, eligible=True,
                                               modelId='other')])),
        )
        for code, decision in refused:
            with self.subTest(code=code), tempfile.TemporaryDirectory() as folder:
                a, params = self.manual_args(folder), self.explicit_params()
                send = Mock(return_value=decision)
                with self.assertRaisesRegex(RpcError, code):
                    rpc.invoke(a, params, send)
                self.assertEqual(send.call_count, 1)
                self.assertFalse(Path(a.state_dir).exists())

    # The host pins the model for these agents itself; rpc.py has no allowlist
    # of its own, so each named agent must pass the same five-field chain.
    AGENT_CANDIDATES = {
        'codex': {'candidateId': 'codex:gpt', 'agent': 'codex', 'profile': 'default',
                  'modelId': 'gpt-5', 'poolId': 'codex_pool'},
        'devin': {'candidateId': 'devin:swe-2-flash', 'agent': 'devin', 'profile': 'default',
                  'modelId': 'swe-2-flash-medium', 'poolId': 'devin_free_models'},
        'pi': {'candidateId': 'pi:default', 'agent': 'pi', 'profile': 'default',
               'modelId': 'model', 'poolId': 'pool'},
        'codebuddy': {'candidateId': 'codebuddy:custom-local:model-x', 'agent': 'codebuddy',
                      'profile': 'default', 'modelId': 'model-x', 'poolId': 'codebuddy_pool'},
        'antigravity': {'candidateId': 'antigravity:slug', 'agent': 'antigravity',
                        'profile': 'default', 'modelId': 'catalog-slug',
                        'poolId': 'antigravity_pool'},
    }

    def agent_chain(self, agent, candidate):
        params = request()
        params['startupAgent'] = agent
        params['autoEvolveCandidate'] = dict(candidate)
        decision = self.explicit_decision(candidate=candidate,
                                          selected=candidate['candidateId'],
                                          rows=[dict(candidate, eligible=True)])
        response = self.explicit_receipt(candidate)
        response['result']['worktree']['createdWithAgent'] = agent
        return params, decision, response

    def test_every_host_supported_agent_pins_its_model(self):
        for agent, candidate in self.AGENT_CANDIDATES.items():
            with self.subTest(agent=agent), tempfile.TemporaryDirectory() as folder:
                a = self.manual_args(folder)
                params, decision, response = self.agent_chain(agent, candidate)
                send = Mock(side_effect=[decision, response])
                result = rpc.invoke(a, params, send)
                self.assertEqual(send.call_args_list[1].args[3]['autoEvolveCandidate'],
                                 candidate)
                rpc.record_delivery(a, params, {'verdict': 'development_started'})
                rpc.verify_refill(a, params, result, Mock(
                    return_value=self.verified_outcome(candidate)))
                attempt = self.attempt(a, params)
                self.assertEqual(attempt['state'], 'Running')
                self.assertEqual(attempt['identity']['agent'], agent)
                self.assertEqual(attempt['identity']['modelId'], candidate['modelId'])

    def test_cli_verifies_identity_for_a_manual_explicit_launch(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            params = self.explicit_params()
            (root / 'params.json').write_text(json.dumps(params))
            (root / 'candidate.json').write_text(json.dumps(self.CANDIDATE))
            argv = ['rpc.py', '--metadata', '/fixture', '--runtime-id', 'runtime-test',
                    '--method', 'worktree.create',
                    '--params-file', str(root / 'params.json'),
                    '--candidate-file', str(root / 'candidate.json'),
                    '--execute', '--state-dir', str(root / 'intents')]
            outcome = self.verified_outcome()
            send = Mock(side_effect=[
                self.explicit_decision(), self.explicit_receipt(),
                {'ok': True, 'result': {'agentStatus': {'isRunningAgent': True,
                                                        'status': 'working'}}},
                outcome])
            invoke, confirm, verify = rpc.invoke, rpc.confirm_delivery, rpc.verify_refill
            stream = io.StringIO()
            with patch.object(sys, 'argv', argv), \
                    patch.object(rpc, 'invoke',
                                 side_effect=lambda a, p: invoke(a, p, send)), \
                    patch.object(rpc, 'confirm_delivery',
                                 side_effect=lambda a, p, r: confirm(a, p, r, send)), \
                    patch.object(rpc, 'verify_refill',
                                 side_effect=lambda a, p, r: verify(a, p, r, send)), \
                    patch.object(sys, 'stdout', stream):
                self.assertEqual(rpc.main(), 0)
            self.assertEqual([call.args[2] for call in send.call_args_list], [
                'agent.quota.recommend', 'worktree.create', 'terminal.agentStatus',
                'agent.quota.launchOutcome'])
            attempt = self.attempt(SimpleNamespace(state_dir=str(root / 'intents')), params)
            self.assertEqual(attempt['state'], 'Running')
            self.assertIs(attempt['explicitCandidate'], True)
            self.assertEqual(json.loads(stream.getvalue())['identity'], outcome['result'])

    def test_preview_shows_the_actual_candidate(self):
        with tempfile.TemporaryDirectory() as folder:
            a = args(Path(folder))
            a.auto_refill = True
            result = rpc.invoke(a, self.explicit_params(), Mock())
            self.assertEqual(result['mode'], 'preview')
            self.assertEqual(result['params']['autoEvolveCandidate'], self.CANDIDATE)

    def test_launch_source_is_not_a_user_field(self):
        params = request()
        params['launchSource'] = 'auto_evolve'
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaisesRegex(RpcError, 'unsupported_create_fields'):
                rpc.invoke(args(Path(folder)), params, Mock())


class AutoEvolveBytecodeHygieneTests(unittest.TestCase):
    """A runtime run must not leave bytes inside the skill artifact (issue #201).

    `swarm/deploy/publish_control_plane.py` copies this skill without `__pycache__`, so a
    `.pyc` written by a run is reported as an artifact change nobody made. Two guards are
    pinned here, because either one alone can be bypassed: every documented invocation
    passes `-B`, and each script entry disables bytecode writing before it can import a
    sibling module, so a caller that forgets `-B` cannot write there either.
    """

    # One command segment: optional `env ...` wrapper and `VAR=value` prefixes, then `python3`,
    # then the rest of the segment.
    COMMAND = re.compile(
        r'^(?:env(?:\s+(?:-[a-zA-Z]+(?:\s+\S+)?|[A-Za-z_][A-Za-z0-9_]*=\S*))*\s+)?'
        r'(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*python3(?=\s|$)(.*)$')
    # First non-space token after `python3` looks like a CLI flag or script/path argument, not
    # prose (e.g. `python3 is required`) or bare inline `` `python3` ``.
    ARG_TOKEN = re.compile(r'^(?:[-\'"$/.;~@*]|\S*[/\\]\S*|\S+\.py(?:\b|$))')

    SIBLING_IMPORT = re.compile(
        r'^[ \t]*(?:from[ \t]+([A-Za-z_][\w.]*)[ \t]+import\b'
        r'|import[ \t]+([A-Za-z_][\w.]*(?:[ \t]*,[ \t]*[A-Za-z_][\w.]*)*))',
        re.M)

    @staticmethod
    def _command_segments(line):
        # Split shell separators (`&&`, `||`, `|`, `;`) and markdown inline-code delimiters out
        # of the line so invocations embedded in prose or compound commands are still inspected.
        return [segment.strip() for segment in re.split(r'(?:&&|\|\||[`|;]+)', line)]

    @staticmethod
    def _has_interpreter_dash_b(rest):
        # `-B` only disables bytecode when passed as an interpreter option before the script
        # path, `-m`, `-c`, or `--`.
        try:
            tokens = shlex.split(rest)
        except ValueError:
            tokens = rest.split()
        index = 0
        while index < len(tokens):
            token = tokens[index]
            if token == '--' or not token.startswith('-') or token == '-':
                return False
            if token in ('-c', '-m'):
                return False
            if token in ('-W', '-X', '--check-hash-based-pycs'):
                index += 2
                continue
            if not token.startswith('--'):
                flags = token[1:]
                stop = min([pos for pos in (flags.find('c'), flags.find('m')) if pos != -1]
                           or [len(flags)])
                if 'B' in flags[:stop]:
                    return True
                if stop < len(flags):
                    return False
            index += 1
        return False

    def _line_offenders(self, document, lines):
        offenders = []
        for number, line in enumerate(lines, 1):
            for segment in self._command_segments(line):
                match = self.COMMAND.match(segment)
                if not match:
                    continue
                rest = match.group(1).strip()
                if not rest or not self.ARG_TOKEN.match(rest):
                    continue
                if self._has_interpreter_dash_b(rest):
                    continue
                offenders.append('%s:%d: documented python3 invocation without -B: %s'
                                 % (document, number, line.strip()))
        return offenders

    def test_invocation_scanner_catches_bypasses_and_ignores_prose(self):
        self.assertEqual([], self._line_offenders('doc.md', [
            'Use `python3` or `python3 is required` in prose.',
            'python3 -B "$SKILL_DIR/scripts/rpc.py" --help',
            'PYTHONPATH=.:tests python3 -B -m unittest core.test_auto_evolve',
            'env -u FOO python3 -uB scripts/rpc.py',
        ]))
        for bad in (
            'python3 "$SKILL_DIR/scripts/rpc.py" --arg -B',
            'cd "$SKILL_DIR" && python3 scripts/rpc.py',
            'env -u FOO python3 scripts/rpc.py',
            'python3 -m unittest -B',
        ):
            with self.subTest(bad=bad):
                self.assertEqual(1, len(self._line_offenders('doc.md', [bad])))

    def test_documented_invocations_pass_dash_b(self):
        offenders = []
        for document in sorted(SKILL_DIR.rglob('*.md')):
            lines = document.read_text(encoding='utf-8').splitlines()
            offenders.extend(self._line_offenders(document, lines))
        self.assertEqual([], offenders, 'issue #201: a run must not write bytecode into the '
                                       'artifact; documented calls need -B\n'
                                       + '\n'.join(offenders))

    def test_entries_disable_bytecode_before_sibling_imports(self):
        script_paths = sorted(SCRIPTS.glob('*.py'))
        self.assertTrue(script_paths, 'expected scripts under %s' % SCRIPTS)
        siblings = {path.stem for path in script_paths}
        for path in script_paths:
            name = path.name
            with self.subTest(script=name):
                text = path.read_text(encoding='utf-8')
                sys_import = re.search(r'(?m)^import sys$', text)
                self.assertIsNotNone(sys_import, '%s: importing sys is required for the guard' % name)
                guard = re.search(r'(?m)^sys\.dont_write_bytecode = True$', text)
                self.assertIsNotNone(
                    guard, '%s: set sys.dont_write_bytecode = True at module top level '
                           '(issue #201)' % name)
                self.assertLess(sys_import.start(), guard.start(),
                                '%s: import sys before the guard' % name)
                for match in self.SIBLING_IMPORT.finditer(text):
                    from_module, plain_modules = match.group(1), match.group(2)
                    modules = [from_module] if from_module else [
                        item.strip() for item in plain_modules.split(',')]
                    for module in modules:
                        if module.split('.')[0] not in siblings - {path.stem}:
                            continue
                        self.assertLess(
                            guard.start(), match.start(),
                            '%s: the sibling import of %s must come after '
                            'sys.dont_write_bytecode = True' % (name, module))

    def test_scripts_write_no_bytecode_when_invoked_without_dash_b(self):
        with tempfile.TemporaryDirectory() as tmp:
            copied = Path(tmp) / 'scripts'
            shutil.copytree(SCRIPTS, copied, ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
            env = {k: v for k, v in os.environ.items() if k != 'PYTHONDONTWRITEBYTECODE'}
            for entry in ('rpc.py', 'launch_mode.py'):
                with self.subTest(entry=entry):
                    finished = subprocess.run(
                        [sys.executable, str(copied / entry), '--help'],
                        capture_output=True, text=True, check=False, env=env)
                    self.assertEqual(finished.returncode, 0, finished.stderr)
            byproducts = sorted(p.relative_to(copied).as_posix()
                                for p in list(copied.rglob('__pycache__'))
                                + list(copied.rglob('*.pyc')))
            self.assertEqual([], byproducts)


class AutoEvolveAgentReceiptTests(unittest.TestCase):
    """A created workspace is not a started agent; the receipt has to say which one happened."""

    def run_create(self, response):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        a, params = args(Path(folder.name), True), request()
        send = Mock(return_value=response)
        error = None
        try:
            rpc.invoke(a, params, send)
        except rpc.AgentNotStarted as caught:
            error = caught
        return error, attempt_dir(a.state_dir, params), send

    def test_started_agent_receipt_is_accepted(self):
        for handle_field in ('agentTerminalHandle', 'startupTerminal'):
            with self.subTest(handle_field=handle_field):
                response = receipt()
                if handle_field == 'startupTerminal':
                    response['result'].pop('agentTerminalHandle')
                error, intent, send = self.run_create(response)
                self.assertIsNone(error)
                send.assert_called_once()
                self.assertTrue((intent / 'response.json').exists())

    def test_missing_handle_is_agent_not_started(self):
        response = receipt()
        response['result'].pop('agentTerminalHandle')
        response['result']['startupTerminal'] = {'spawned': True}
        error, intent, send = self.run_create(response)
        self.assertIsInstance(error, rpc.AgentNotStarted)
        self.assertIn('no_agent_terminal_handle', str(error))
        send.assert_called_once()  # judged, not retried
        self.assertTrue((intent / 'intent.json').exists())
        self.assertTrue((intent / 'response.json').exists())

    def test_receipt_for_another_agent_is_agent_not_started(self):
        error, intent, send = self.run_create(receipt(agent='codex'))
        self.assertIsInstance(error, rpc.AgentNotStarted)
        self.assertIn('agent_identity_mismatch', str(error))
        send.assert_called_once()
        self.assertTrue((intent / 'response.json').exists())

    def test_unverifiable_agent_identity_is_agent_not_started(self):
        response = receipt()
        response['result']['worktree'].pop('createdWithAgent')
        error, _, _ = self.run_create(response)
        self.assertIsInstance(error, rpc.AgentNotStarted)
        self.assertIn('agent_identity_missing', str(error))

    def test_cli_exits_non_zero_with_agent_not_started_code(self):
        with tempfile.TemporaryDirectory() as folder:
            params = Path(folder) / 'params.json'
            params.write_text(json.dumps(request()))
            argv = ['rpc.py', '--metadata', '/fixture', '--runtime-id', 'runtime-test',
                    '--method', 'worktree.create', '--params-file', str(params),
                    '--execute', '--state-dir', str(Path(folder) / 'intents')]
            stream = io.StringIO()
            refusal = rpc.AgentNotStarted('agent_not_started: no_agent_terminal_handle')
            with patch.object(sys, 'argv', argv), patch.object(rpc, 'invoke', side_effect=refusal), \
                    patch.object(sys, 'stderr', stream):
                self.assertEqual(rpc.main(), 1)
            output = json.loads(stream.getvalue())
            self.assertEqual(output['error']['code'], 'agent_not_started')
            self.assertIs(output['ok'], False)

    def test_cli_records_launch_unconfirmed_before_reporting(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            params = root / 'params.json'
            params.write_text(json.dumps(request()))
            argv = ['rpc.py', '--metadata', '/fixture', '--runtime-id', 'runtime-test',
                    '--method', 'worktree.create', '--params-file', str(params),
                    '--execute', '--state-dir', str(root / 'intents')]
            original = rpc.invoke
            send = Mock(return_value=receipt())
            stream = io.StringIO()
            failure = rpc.LaunchUnconfirmed('launch_unconfirmed: fixture',
                                            details={'reason': 'no-turn-observed'})
            with patch.object(sys, 'argv', argv), \
                    patch.object(rpc, 'invoke',
                                 side_effect=lambda a, p: original(a, p, send)), \
                    patch.object(rpc, 'confirm_delivery', side_effect=failure), \
                    patch.object(sys, 'stderr', stream):
                self.assertEqual(rpc.main(), 1)
            self.assertEqual(json.loads(stream.getvalue())['error']['code'],
                             'launch_unconfirmed')
            ref = lifecycle.attempt_ref(request())
            attempt = lifecycle.read_attempts(root / 'intents', ref['taskKey'])[0]
            self.assertEqual(attempt['state'], 'Unconfirmed')
            self.assertEqual(attempt['failure']['code'], 'launch_unconfirmed')


class AutoEvolveTransportTests(unittest.TestCase):
    def exchange(self, respond, timeout=1, method='status.get'):
        with tempfile.TemporaryDirectory(prefix='ae-', dir='/tmp') as folder:
            endpoint = str(Path(folder) / 'rpc.sock')
            metadata = Path(folder) / 'metadata.json'
            metadata.write_text(json.dumps({'runtimeId': 'runtime-test', 'authToken': 'fixture-secret',
                                           'transports': [{'kind': 'unix', 'endpoint': endpoint}]}))
            errors = []
            with socket.socket(socket.AF_UNIX) as server:
                server.bind(endpoint)
                server.listen(1)
                server.settimeout(2)

                def serve():
                    try:
                        conn, _ = server.accept()
                        with conn:
                            conn.settimeout(2)
                            with conn.makefile('rb') as stream:
                                req = json.loads(stream.readline())
                            self.assertEqual(req['authToken'], 'fixture-secret')
                            self.assertEqual(req['method'], method)
                            respond(conn, req)
                    except Exception as error:
                        errors.append(error)

                thread = threading.Thread(target=serve)
                thread.start()
                try:
                    return call(metadata, 'runtime-test', method, {}, timeout)
                finally:
                    thread.join(3)
                    self.assertFalse(thread.is_alive())
                    if errors:
                        raise errors[0]

    @staticmethod
    def frame(req):
        return {'id': req['id'], 'ok': True, 'result': {'ready': True},
                '_meta': {'runtimeId': 'runtime-test'}}

    def test_orchestration_mutations_carry_the_contract_version(self):
        for method in ('orchestration.runCreate', 'orchestration.runUnbind'):
            seen = []

            def respond(conn, req, method=method):
                seen.append(req)
                conn.sendall((json.dumps(self.frame(req)) + '\n').encode())

            with self.subTest(method=method):
                self.exchange(respond, method=method)
                self.assertEqual(seen[0]['orchestrationContractVersion'], 1)

    def test_non_orchestration_call_omits_the_contract_version(self):
        seen = []

        def respond(conn, req):
            seen.append(req)
            conn.sendall((json.dumps(self.frame(req)) + '\n').encode())

        self.exchange(respond)
        self.assertNotIn('orchestrationContractVersion', seen[0])

    def test_keepalive_and_split_frame(self):
        def respond(conn, req):
            wire = (json.dumps(self.frame(req)) + '\n').encode()
            conn.sendall(b'{"_keepalive":true}\n' + wire[:12])
            conn.sendall(wire[12:])
        self.assertTrue(self.exchange(respond)['result']['ready'])

    def test_mismatched_request_and_runtime_and_envelope(self):
        for kind in ('id', '_meta', 'ok'):
            def respond(conn, req):
                frame = self.frame(req)
                frame[kind] = 'bad'
                conn.sendall((json.dumps(frame) + '\n').encode())
            with self.subTest(kind=kind), self.assertRaises(RpcError):
                self.exchange(respond)

    def test_eof_is_unknown(self):
        with self.assertRaisesRegex(RpcError, 'outcome unknown'):
            self.exchange(lambda conn, req: None)

    def test_connect_send_and_receive_share_one_deadline(self):
        connection = Mock()
        connection.recv.return_value = (json.dumps(self.frame({'id': 'fixture-id'})) + '\n').encode()
        with patch('rpc_transport.read_metadata', return_value=('/fixture.sock', 'fixture')), \
                patch('rpc_transport.uuid.uuid4', return_value='fixture-id'), \
                patch('rpc_transport.time.monotonic', side_effect=[100, 100, 102, 104]), \
                patch('rpc_transport.socket.socket') as socket_factory:
            socket_factory.return_value.__enter__.return_value = connection
            self.assertTrue(call('/fixture', 'runtime-test', 'status.get', {}, timeout=5)['ok'])
        self.assertEqual([c.args[0] for c in connection.settimeout.call_args_list], [5, 3, 1])

    def test_no_send_after_connect_exhausts_deadline(self):
        connection = Mock()
        with patch('rpc_transport.read_metadata', return_value=('/fixture.sock', 'fixture')), \
                patch('rpc_transport.time.monotonic', side_effect=[100, 100, 106]), \
                patch('rpc_transport.socket.socket') as socket_factory:
            socket_factory.return_value.__enter__.return_value = connection
            with self.assertRaisesRegex(RpcError, 'runtime_timeout'):
                call('/fixture', 'runtime-test', 'status.get', {}, timeout=5)
        connection.connect.assert_called_once()
        connection.sendall.assert_not_called()

    def test_deadline_is_not_extended_by_keepalives(self):
        def respond(conn, req):
            for _ in range(30):
                try:
                    conn.sendall(b'{"_keepalive":true}\n')
                except BrokenPipeError:
                    return
                threading.Event().wait(0.01)
        with self.assertRaises((TimeoutError, RpcError)):
            self.exchange(respond, timeout=0.03)

    def test_oversized_and_invalid_frames_fail_closed(self):
        with patch('rpc_transport.MAX_FRAME', 32):
            with self.assertRaisesRegex(RpcError, 'frame_too_large'):
                self.exchange(lambda conn, req: conn.sendall(b'x' * 33 + b'\n'))
        with self.assertRaises(ValueError):
            self.exchange(lambda conn, req: conn.sendall(b'not-json\n'))

    def test_native_error_envelope_preserved(self):
        def respond(conn, req):
            frame = self.frame(req)
            frame.pop('result')
            frame.update(ok=False, error={'code': 'runtime_access_denied'})
            conn.sendall((json.dumps(frame) + '\n').encode())
        self.assertEqual(self.exchange(respond)['error']['code'], 'runtime_access_denied')

    def test_metadata_identity_refused_before_connect(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'meta.json'
            path.write_text(json.dumps({'runtimeId': 'other', 'authToken': 'do-not-print'}))
            with self.assertRaisesRegex(RpcError, 'runtime_identity_mismatch') as caught:
                call(path, 'runtime-test', 'status.get', {})
            self.assertEqual(caught.exception.code, 'runtime_identity_mismatch')
            self.assertEqual(caught.exception.details,
                             'rediscover; do not switch runtime')
            self.assertIn('rediscover; do not switch runtime', str(caught.exception))
            self.assertNotIn('do-not-print', str(caught.exception))

    def test_legacy_metadata_and_no_unix(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'meta.json'
            meta = {'runtimeId': 'r', 'authToken': 'fixture',
                    'transport': {'kind': 'unix', 'endpoint': '/tmp/fixture.sock'}}
            path.write_text(json.dumps(meta))
            from rpc_transport import read_metadata
            self.assertEqual(read_metadata(path, 'r')[0], '/tmp/fixture.sock')
            meta['transport']['kind'] = 'websocket'
            path.write_text(json.dumps(meta))
            with self.assertRaises(RpcError):
                read_metadata(path, 'r')


def _load_script(name):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / f'{name}.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


launch_mode = _load_script('launch_mode')


def swarm_facts(**overrides):
    facts = {
        'issue_url': 'https://github.com/example/project/issues/87',
        'repo_path': '/workspace/swarm-orca',
        'base_ref': 'a' * 40,
        'requires_parallel_roles': False,
        'requires_dag': False,
        'cross_repo': False,
        'single_check_suffices': False,
        'needs_deploy_or_merge': False,
        'swarm_benefit_argued': True,
    }
    facts.update(overrides)
    return facts


def swarm_authorization(**overrides):
    authorization = {
        'allows_swarm': True,
        'max_workers': 4,
        'budget': 'unlimited',
        'write_scope': 'worktree',
        'merge_deploy': False,
    }
    authorization.update(overrides)
    return authorization


class AutoEvolveLaunchModeTests(unittest.TestCase):
    """The launch verdict and the unattended prompt must follow only the supplied inputs."""

    def decide(self, facts=None, authorization=None):
        return launch_mode.decide_launch_mode(
            swarm_facts() if facts is None else facts,
            swarm_authorization() if authorization is None else authorization,
        )

    def test_no_signal_is_single(self):
        verdict = self.decide()
        self.assertEqual(verdict['mode'], 'single')
        self.assertIsNone(verdict['max_workers'])
        self.assertIsNone(verdict['policy'])
        self.assertEqual(verdict['reason'], 'no swarm signal')

    def test_facts_launch_mode_mentored_stays_single(self):
        # Issue #525: `facts.<issue>.launchMode` is a mentored *planning*
        # input for auto_evolve_plan, not a launch_mode signal — the entry
        # verdict must remain single with zero behavior change.
        verdict = self.decide(swarm_facts(launchMode='mentored'))
        self.assertEqual(verdict['mode'], 'single')
        self.assertEqual(verdict['reason'], 'no swarm signal')

    def test_single_check_settles_even_with_signal(self):
        verdict = self.decide(swarm_facts(requires_parallel_roles=True, single_check_suffices=True))
        self.assertEqual(verdict['mode'], 'single')
        self.assertEqual(verdict['reason'], 'one check or experiment settles the task')

    def test_single_does_not_require_or_invent_swarm_limits(self):
        for facts in (
            swarm_facts(),
            swarm_facts(requires_parallel_roles=True, single_check_suffices=True),
            swarm_facts(requires_parallel_roles=True),
        ):
            with self.subTest(facts=facts):
                authorization = {}
                plan = launch_mode.plan_launch(facts, authorization)
                self.assertEqual(plan['decision']['mode'], 'single')
                self.assertIsNone(plan['decision']['max_workers'])
                self.assertIsNone(plan['decision']['policy'])
                self.assertIsNone(plan['prompt'])
                self.assertEqual(authorization, {})

    def test_deploy_or_merge_blocks_even_with_authorization(self):
        verdict = self.decide(swarm_facts(requires_parallel_roles=True, needs_deploy_or_merge=True))
        self.assertEqual(verdict['mode'], 'blocked')
        self.assertIn('does not authorize', verdict['reason'])

    def test_cross_repo_blocks_because_one_worktree_cannot_be_authorized(self):
        verdict = self.decide(
            swarm_facts(cross_repo=True),
            swarm_authorization(budget=100),
        )
        self.assertEqual(verdict['mode'], 'blocked')
        self.assertEqual(verdict['signals'], ['cross_repo'])
        self.assertIn('several repositories', verdict['reason'])
        self.assertIn('one worktree', verdict['reason'])

    def test_signal_without_benefit_argument_stays_single(self):
        facts = swarm_facts(requires_parallel_roles=True)
        facts.pop('swarm_benefit_argued')
        verdict = self.decide(facts, swarm_authorization())
        self.assertEqual(verdict['mode'], 'single')
        self.assertEqual(
            verdict['reason'],
            'swarm signal present but the benefit argument is missing or unsupported',
        )
        self.assertIsNone(verdict['policy'])

    def test_unsupported_benefit_argument_stays_single(self):
        verdict = self.decide(
            swarm_facts(requires_dag=True, swarm_benefit_argued=False),
            swarm_authorization(),
        )
        self.assertEqual(verdict['mode'], 'single')
        self.assertIn('benefit argument', verdict['reason'])

    def test_benefit_argument_never_overrides_blocked_facts(self):
        blocking_facts = (
            {'cross_repo': True},
            {'needs_deploy_or_merge': True},
        )
        for blocked_fact in blocking_facts:
            for benefit in (True, False, None):
                facts = swarm_facts(requires_parallel_roles=True, **blocked_fact)
                if benefit is None:
                    facts.pop('swarm_benefit_argued')
                else:
                    facts['swarm_benefit_argued'] = benefit
                with self.subTest(blocked_fact=blocked_fact, benefit=benefit):
                    plan = launch_mode.plan_launch(facts, swarm_authorization())
                    self.assertEqual(plan['decision']['mode'], 'blocked')
                    self.assertIsNone(plan['prompt'])

    def test_cross_repo_blocks_before_single_check_and_shape_choice(self):
        verdict = self.decide(
            swarm_facts(cross_repo=True, requires_parallel_roles=True, single_check_suffices=True)
        )
        self.assertEqual(verdict['mode'], 'blocked')
        self.assertIn('several repositories', verdict['reason'])

    def test_signal_without_authorization_stays_single(self):
        verdict = self.decide(
            swarm_facts(requires_parallel_roles=True),
            swarm_authorization(allows_swarm=False),
        )
        self.assertEqual(verdict['mode'], 'single')
        self.assertEqual(verdict['reason'], 'swarm signal present but swarm is not authorized')
        self.assertEqual(verdict['signals'], ['requires_parallel_roles'])

    def test_complete_policy_selects_swarm(self):
        authorization = swarm_authorization()
        verdict = self.decide(swarm_facts(requires_parallel_roles=True), authorization)
        self.assertEqual(verdict['mode'], 'swarm')
        self.assertEqual(verdict['max_workers'], 4)
        self.assertEqual(verdict['signals'], ['requires_parallel_roles'])
        self.assertEqual(
            verdict['policy'],
            {'budget': 'unlimited', 'write_scope': 'worktree', 'merge_deploy': False},
        )

    def test_missing_authorization_field_blocks_instead_of_defaulting(self):
        cases = (
            (
                'max_workers',
                'max_workers authorization is missing; the user must state it (1-1000)',
            ),
            ('budget', 'budget authorization is missing'),
        )
        for field, reason in cases:
            with self.subTest(field=field):
                authorization = swarm_authorization()
                authorization.pop(field)
                verdict = self.decide(swarm_facts(requires_parallel_roles=True), authorization)
                self.assertEqual(verdict['mode'], 'blocked')
                self.assertEqual(verdict['reason'], reason)
                self.assertIsNone(verdict['max_workers'])

    def test_numeric_budget_and_string_workers(self):
        verdict = self.decide(
            swarm_facts(requires_dag=True),
            swarm_authorization(budget=250, max_workers='6'),
        )
        self.assertEqual(verdict['mode'], 'swarm')
        self.assertEqual(verdict['max_workers'], 6)
        self.assertEqual(verdict['policy']['budget'], 250)

    def test_invalid_budget_blocks(self):
        for budget in (0, -5, 'abc', True, ''):
            with self.subTest(budget=budget):
                verdict = self.decide(
                    swarm_facts(requires_parallel_roles=True),
                    swarm_authorization(budget=budget),
                )
                self.assertEqual(verdict['mode'], 'blocked')
                self.assertIn('budget', verdict['reason'])

    def test_write_scope_must_be_worktree(self):
        for scope in (None, 'repo', 'primary'):
            with self.subTest(scope=scope):
                verdict = self.decide(
                    swarm_facts(requires_parallel_roles=True),
                    swarm_authorization(write_scope=scope),
                )
                self.assertEqual(verdict['mode'], 'blocked')
                self.assertIn('write_scope', verdict['reason'])

    def test_merge_deploy_must_be_explicitly_false(self):
        for value in (True, None, 'false'):
            with self.subTest(value=value):
                verdict = self.decide(
                    swarm_facts(requires_parallel_roles=True),
                    swarm_authorization(merge_deploy=value),
                )
                self.assertEqual(verdict['mode'], 'blocked')
                self.assertIn('merge_deploy', verdict['reason'])

    def test_invalid_max_workers_blocks(self):
        for value in (0, 1001, True, 'four', '3.5'):
            with self.subTest(value=value):
                verdict = self.decide(
                    swarm_facts(requires_parallel_roles=True),
                    swarm_authorization(max_workers=value),
                )
                self.assertEqual(verdict['mode'], 'blocked')
                self.assertIn('not a whole number', verdict['reason'])

    def test_overlapping_signals_are_all_reported(self):
        verdict = self.decide(swarm_facts(requires_parallel_roles=True, requires_dag=True))
        self.assertEqual(verdict['mode'], 'swarm')
        self.assertEqual(verdict['signals'], ['requires_parallel_roles', 'requires_dag'])

    def test_missing_issue_url_blocks_swarm(self):
        for value in (None, '', '   '):
            with self.subTest(value=value):
                facts = swarm_facts(requires_parallel_roles=True)
                if value is None:
                    facts.pop('issue_url')
                else:
                    facts['issue_url'] = value
                verdict = self.decide(facts)
                self.assertEqual(verdict['mode'], 'blocked')
                self.assertIn('issue URL', verdict['reason'])

    def test_prompt_states_the_unattended_policy(self):
        prompt = launch_mode.build_swarm_prompt(
            issue_url='https://github.com/example/project/issues/87',
            repo_path='/workspace/swarm-orca',
            base_ref='a' * 40,
            max_workers=4,
        )
        self.assertIn('https://github.com/example/project/issues/87', prompt)
        self.assertIn('max_workers=4', prompt)
        self.assertIn('不设上限', prompt)
        self.assertIn('仅本 worktree', prompt)
        self.assertIn('不允许合并、部署、重启服务或关闭 issue', prompt)
        self.assertIn('SHA', prompt)
        self.assertIn('无人值守', prompt)
        self.assertIn('swarm/skills/swarm-orchestration/SKILL.md', prompt)

    def test_prompt_never_widens_authority(self):
        cases = [
            ({'issue_url': ''}, 'issue_url is required'),
            ({'max_workers': None}, 'max_workers is required'),
            ({'max_workers': 0}, 'whole number'),
            ({'max_workers': True}, 'whole number'),
            ({'budget': 0}, 'budget must be'),
            ({'write_scope': 'repo'}, 'write_scope must be'),
            ({'merge_deploy': True}, 'merge_deploy must be false'),
        ]
        for overrides, reason in cases:
            kwargs = {
                'issue_url': 'https://github.com/e/p/issues/1',
                'max_workers': 4,
                **overrides,
            }
            with self.subTest(kwargs=kwargs), self.assertRaisesRegex(ValueError, reason):
                launch_mode.build_swarm_prompt(**kwargs)

    def test_plan_launch_carries_the_prompt_only_for_swarm(self):
        plan = launch_mode.plan_launch(
            swarm_facts(requires_parallel_roles=True), swarm_authorization()
        )
        self.assertEqual(plan['decision']['mode'], 'swarm')
        self.assertIn('https://github.com/example/project/issues/87', plan['prompt'])
        single = launch_mode.plan_launch(swarm_facts(), swarm_authorization())
        self.assertEqual(single['decision']['mode'], 'single')
        self.assertIsNone(single['prompt'])

    def test_project_policy_customizes_coordinator_skill_path(self):
        facts = swarm_facts(
            requires_parallel_roles=True,
            projectPolicy={'coordinatorSkillPath': 'skills/coord/COORDINATOR.md'},
        )
        plan = launch_mode.plan_launch(facts, swarm_authorization())
        self.assertEqual(plan['decision']['mode'], 'swarm')
        self.assertIn('skills/coord/COORDINATOR.md', plan['prompt'])
        self.assertNotIn('swarm/skills/swarm-orchestration/SKILL.md', plan['prompt'])

    def test_invalid_coordinator_skill_path_is_refused(self):
        with self.assertRaisesRegex(ValueError, 'coordinatorSkillPath'):
            launch_mode.build_swarm_prompt(
                issue_url='https://github.com/e/p/issues/1', max_workers=4,
                coordinator_skill_path='/absolute/SKILL.md')

    def test_cli_prints_json_verdict(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            facts_file = root / 'facts.json'
            auth_file = root / 'authorization.json'
            facts_file.write_text(json.dumps(swarm_facts(requires_parallel_roles=True)))
            auth_file.write_text(json.dumps(swarm_authorization()))
            stream = io.StringIO()
            with patch.object(sys, 'stdout', stream):
                self.assertEqual(
                    launch_mode.main(
                        ['--facts-file', str(facts_file), '--authorization-file', str(auth_file)]
                    ),
                    0,
                )
            output = json.loads(stream.getvalue())
            self.assertEqual(output['decision']['mode'], 'swarm')
            self.assertEqual(output['decision']['max_workers'], 4)
            self.assertIn('max_workers=4', output['prompt'])


class AutoEvolveDeliveryAssertionTests(unittest.TestCase):
    """A started agent is not a delivered brief; the CLI has to say which one it saw."""

    def run_cli(self, invoke_result=None, confirmation=None, method='worktree.create',
                execute=True):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        params = Path(folder.name) / 'params.json'
        params.write_text(json.dumps(request()))
        argv = ['rpc.py', '--metadata', '/fixture', '--runtime-id', 'runtime-test',
                '--method', method, '--params-file', str(params),
                '--delivery-timeout', '1', '--delivery-poll', '0.1']
        if execute:
            argv += ['--execute', '--state-dir', str(Path(folder.name) / 'intents')]
            # The real invoke records these before judging; pre-seed them so a verdict's evidence
            # has the same neighbour it has in production (invoke itself is patched below).
            root = Path(folder.name) / 'intents'
            root.mkdir(parents=True, exist_ok=True)
            seeded = request()
            ref = lifecycle.attempt_ref(seeded)
            ledger = rpc.lifecycle_module()
            ledger.reserve(root, ref, ledger.task_record(seeded),
                           {'origin': 'manual', 'runtimeId': 'runtime-test'})
            ledger.record_attempt_evidence(root, ref, 'intent',
                                           {'state': 'intent_outcome_unknown'})
            ledger.record_attempt_evidence(root, ref, 'response', receipt())
        stdout, stderr = io.StringIO(), io.StringIO()
        patches = [patch.object(sys, 'argv', argv), patch.object(sys, 'stdout', stdout),
                   patch.object(sys, 'stderr', stderr),
                   patch.object(rpc, 'invoke', return_value=invoke_result or receipt())]
        if confirmation is not None:
            patches.append(patch.object(rpc, 'confirm_delivery', side_effect=confirmation)
                           if isinstance(confirmation, BaseException)
                           else patch.object(rpc, 'confirm_delivery', return_value=confirmation))
        else:
            patches.append(patch.object(rpc, 'confirm_delivery',
                                        side_effect=AssertionError('not expected')))
        for active in patches:
            active.start()
            self.addCleanup(active.stop)
        code = rpc.main()
        return code, stdout.getvalue(), stderr.getvalue(), Path(folder.name)

    def test_observed_delivery_is_reported_beside_the_receipt(self):
        started = {'verdict': 'development_started', 'reason': 'turn-observed',
                   'evidence': {'agentHandle': 'term-agent-1', 'statusReads': 2}}
        code, stdout, _, _ = self.run_cli(confirmation=started)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(stdout)['delivery'], started)

    def test_unconfirmed_delivery_exits_non_zero_and_keeps_evidence(self):
        verdict = {'verdict': 'launch_unconfirmed', 'reason': 'no-turn-observed',
                   'evidence': {'agentHandle': 'term-agent-1', 'agentHandlePresent': True,
                                'agentRunningObserved': True, 'lastAgentStatus': 'idle',
                                'launchOutputClass': 'shell-compatibility'}}
        failure = rpc.LaunchUnconfirmed('launch_unconfirmed: no turn started', details=verdict)
        code, stdout, stderr, folder = self.run_cli(confirmation=failure)
        self.assertEqual(code, 1)
        self.assertEqual(stdout, '')
        output = json.loads(stderr)
        self.assertEqual(output['error']['code'], 'launch_unconfirmed')
        self.assertEqual(output['error']['details'], verdict)
        # The verdict is retained next to the attempt it judged; nothing is resent or cleaned up.
        directory = attempt_dir(folder / 'intents', request())
        self.assertTrue((directory / 'intent.json').exists())
        self.assertTrue((directory / 'response.json').exists())
        self.assertEqual(json.loads((directory / 'delivery.json').read_text()), verdict)

    def test_read_methods_and_preview_skip_the_delivery_observation(self):
        for method, execute in (('status.get', True), ('worktree.create', False)):
            with self.subTest(method=method, execute=execute):
                code, stdout, _, _ = self.run_cli(invoke_result={'ok': True, 'result': {}},
                                                  method=method, execute=execute)
                self.assertEqual(code, 0)
                self.assertNotIn('delivery', json.loads(stdout))

    def test_agent_status_is_a_read_method(self):
        rpc.validate('terminal.agentStatus', {'terminal': 'term-agent-1'})
        with self.assertRaises(RpcError):
            rpc.validate('terminal.send', {'terminal': 'term-agent-1', 'text': 'x'})

    def test_execute_archive_dir_persists_in_ledger_without_polluting_create_payload(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            a, params = args(root, True), request()
            archive = str(root / 'archive' / 'issue-123-example')
            a.archive_dir = archive
            sent_payloads = []

            def fake_transport(metadata, runtime, method, payload, timeout):
                sent_payloads.append((method, dict(payload)))
                return receipt()

            rpc.invoke(a, params, fake_transport)
            self.assertEqual(len(sent_payloads), 1)
            method, payload = sent_payloads[0]
            self.assertEqual(method, 'worktree.create')
            self.assertNotIn('archiveDir', payload)
            self.assertNotIn('archive_dir', payload)
            self.assertNotIn('archiveDir', rpc.CREATE_FIELDS)
            ref = lifecycle.attempt_ref(params)
            attempt = lifecycle.read_attempts(Path(a.state_dir), ref['taskKey'])[0]
            self.assertEqual(attempt['archiveDir'], archive)

    def test_relative_archive_dir_rejected_before_rpc_or_intent(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            a, params = args(root, True), request()
            a.archive_dir = 'relative/archive'
            send = Mock()
            with self.assertRaisesRegex(RpcError, 'absolute_archive_dir_required'):
                rpc.invoke(a, params, send)
            send.assert_not_called()
            self.assertFalse(Path(a.state_dir).exists())


if __name__ == '__main__':
    unittest.main()
