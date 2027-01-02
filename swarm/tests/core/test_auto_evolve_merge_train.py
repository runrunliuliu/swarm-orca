"""Issue #703 (AD8): Auto Evolve delivery staged through the peer Merge Train.

Exercises ``auto_evolve_merge_train`` over the AD7 isolated fixture (real bare
remote, primary checkout + worktree, fake runtime transport). The Forgejo side
is a stub API — the hosted merge itself is covered by
``test_peer_merge_train_pr``; here the journal is the contract under test:
enqueue fencing, slot release, publish-guard revocation, merge write-back and
failure blocking. Nothing touches Orca, GitHub or a real remote.
"""

import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import auto_evolve_delivery_policy as delivery_policy
import auto_evolve_delivery_queue as delivery_queue
import auto_evolve_lifecycle as lifecycle
import auto_evolve_merge_train as merge_train_sync
from peer_swarm.forgejo import ForgejoClient
from peer_swarm.github import GitHubPrClient

from core.test_auto_evolve_delivery_queue import delivered_history
from core.test_auto_evolve_delivery_ad7 import Ad7Case, POLICY, policy_doc

MERGE_SHA = 'b' * 40


class FakeForgejoApi:
    """Minimal ForgejoClient stand-in for enqueue/settle probes."""

    repository = 'example/project'

    def __init__(self, pulls=(), *, closed=None):
        self.pulls = list(pulls)
        self.closed = closed
        self.merged_calls = []

    def list_open_pulls(self, page=1, limit=50):
        return self.pulls if page == 1 else []

    def get_pull(self, index):
        for pull in self.pulls:
            if pull.get('index') == index:
                return pull
        if self.closed is not None and self.closed.get('index') == index:
            return self.closed
        return {'index': index, 'state': 'open', 'merged': False}

    def merge_pull_request(self, index, head_sha=None, message=None):
        self.merged_calls.append({'index': index, 'head_sha': head_sha,
                                  'message': message})
        return {}


def open_pull(index=7, *, head_sha, branch='feature-x', base='main',
              repo='example/project', url=None):
    return {'index': index, 'state': 'open', 'merged': False,
            'html_url': url or 'https://forgejo.example/%s/pulls/%d'
                        % (repo, index),
            'head': {'ref': branch, 'sha': head_sha,
                     'repo': {'full_name': repo}},
            'base': {'ref': base}}


class StubTrain:
    "``MergeTrain`` stand-in: records construction, returns a fixed tick."""

    def __init__(self, outcome=None, error=None):
        self.outcome = outcome if outcome is not None else {}
        self.error = error
        self.ticks = 0
        self.closed = False
        self.kwargs = None

    def tick(self):
        self.ticks += 1
        if self.error is not None:
            raise self.error
        return self.outcome

    def close(self):
        self.closed = True


class Ad8Case(Ad7Case):
    def setUp(self):
        super().setUp()
        self.tmp2 = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp2.cleanup)
        base = Path(self.tmp2.name).resolve()
        self.train_state = base / 'train-state'
        self.train_state.mkdir()
        self.plan_path = base / 'peer-plan.json'
        self.plan_path.write_text(json.dumps({'integration': {
            'enabled': True, 'remoteUrl': str(self.remote),
            'mainBranch': 'main', 'verifyCommand': ['true'],
            'verifyLimits': {'cpuSeconds': 60, 'memoryBytes': 1 << 30},
            'verifyTimeoutMs': 60000}}))
        self.mt_policy = policy_doc()
        self.mt_policy['mergeTrain'] = {
            'plan': str(self.plan_path), 'stateDir': str(self.train_state)}
        self.enable(self.mt_policy)
        delivery_queue.ensure_watermark(self.root, self.mt_policy, 1000)
        self.normalized = delivery_queue.resolve_policy(self.root)

    # ------------------------------------------------------------ helpers

    def api(self, pulls=(), **kwargs):
        return FakeForgejoApi(pulls, **kwargs)

    def journal_append(self, record):
        path = self.train_state / 'integrator.jsonl'
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('a', encoding='utf-8') as handle:
            handle.write(json.dumps(record) + '\n')

    def post_id(self, ref):
        state = self.state(ref)
        return (state.get('detail') or {}).get('mergeTrain', {}).get('postId')

    def merge_ok(self, ref, *, sha=MERGE_SHA, via='forgejo_merge'):
        self.journal_append({
            'type': 'merge_ok', 'postId': self.post_id(ref),
            'sourceSha': self.head, 'newMainSha': sha, 'via': via,
            'prIndex': 7, 'taskKey': ref['taskKey']})

    def merge_fail(self, ref, *, reason='forgejo_merge_rejected'):
        self.journal_append({
            'type': 'merge_fail', 'postId': self.post_id(ref),
            'sourceSha': self.head, 'reason': reason, 'stage': 'merge',
            'prIndex': 7, 'taskKey': ref['taskKey']})

    def sync_train(self, api=None, train=None, at=None):
        """``merge_train_sync.sync`` with the Forgejo client and train injected."""
        api = api if api is not None else self.api()
        train = train if train is not None else StubTrain()
        calls = []

        def factory(block, root, *, api, guard, plan):
            calls.append({'block': block, 'api': api, 'guard': guard,
                          'plan': plan})
            return train

        result = merge_train_sync.sync(
            self.root, policy=self.normalized,
            at=self.wall_now if at is None else at,
            forgejo_client=api, train_factory=factory)
        result['_train'] = train
        result['_factory_calls'] = calls
        return result

    def sync_mt(self, transport, *, api=None, train=None):
        """``self.sync`` with the merge-train Forgejo client and train stubbed."""
        api = api if api is not None else self.api()
        train = train if train is not None else StubTrain()

        def factory(block, root, *, api, guard, plan):
            return train

        with mock.patch.object(merge_train_sync, 'build_forgejo_client',
                               lambda block: (api, {})), \
                mock.patch.object(merge_train_sync, '_make_train', factory):
            return self.sync(transport)

    def enqueue(self, ref, api=None):
        return merge_train_sync.enqueue_verifying(
            self.root, policy=self.normalized,
            api=api if api is not None else self.api(
                [open_pull(head_sha=self.head)]),
            at=self.wall_now)


class EnqueueTests(Ad8Case):
    def test_verifying_request_enqueues_pending_merge_with_train_fields(self):
        ref = self.accepted()
        transport = self.transport()
        self.sync(transport)
        self.assertEqual(self.state(ref)['stage'], 'verifying')
        instruction = next(c for c in transport.calls
                           if c['method'] == 'taskWorkbench.deliverInstruction')
        self.assertIs(instruction['params']['mergeTrain'], True)

        api = self.api([open_pull(head_sha=self.head)])
        enqueued = self.enqueue(ref, api)
        self.assertEqual(enqueued, [ref['taskKey']])
        state = self.state(ref)
        self.assertEqual(state['stage'], 'pending_merge')
        train = state['detail']['mergeTrain']
        self.assertEqual(train['prIndex'], 7)
        self.assertEqual(train['sourceSha'], self.head)
        self.assertEqual(train['sourceBranch'], 'feature-x')
        self.assertEqual(train['baseRef'], 'main')
        self.assertTrue(train['postId'].startswith('auto-evolve:'))
        self.assertIn(ref['taskKey'], train['postId'])
        # The agent slot is released: pending_merge is not claimable and does
        # not count against maxConcurrent.
        with self.assertRaises(delivery_queue.DeliveryQueueError) as ctx:
            delivery_queue.claim_delivery(
                self.root, ref['taskKey'], holder='manual:probe',
                at=self.wall_now)
        self.assertIn(ctx.exception.code,
                      ('delivery_not_claimable', 'delivery_lease_held'))

    def test_pending_merge_releases_slot_for_next_request(self):
        self.write_attempt_archive()
        first = self.accepted(issue=123, attempt='attempt-1')
        second = self.accepted(issue=124, attempt='attempt-2')
        transport = self.transport()
        # Both accepted facts materialize; maxConcurrent=1 launches only one.
        self.sync(transport)
        launched = [c for c in transport.calls
                    if c['method'] == 'terminal.create']
        self.assertEqual(len(launched), 1)
        # Whichever launched reaches verifying; the other stays pending.
        stages = {self.state(first)['stage'], self.state(second)['stage']}
        self.assertEqual(stages, {'verifying', 'pending'})
        verifying = first if self.state(first)['stage'] == 'verifying' \
            else second
        # Its PR appears: enqueue -> pending_merge frees the slot, and the
        # pending sibling is claimed on the very next sweep.
        api = self.api([open_pull(head_sha=self.head)])
        self.enqueue(verifying, api)
        self.assertEqual(self.state(verifying)['stage'], 'pending_merge')
        outcome = self.sync_mt(transport, api=api)
        self.assertTrue(outcome.get('launches'), outcome)
        other = second if verifying is first else first
        self.assertEqual(self.state(other)['stage'], 'verifying')

    def test_wrong_head_or_base_never_enqueues(self):
        ref = self.accepted()
        transport = self.transport()
        self.sync(transport)
        for pulls in (
                [open_pull(head_sha='c' * 40)],
                [open_pull(head_sha=self.head, base='release')]):
            api = self.api(pulls)
            self.assertEqual(self.enqueue(ref, api), [])
            self.assertEqual(self.state(ref)['stage'], 'verifying')

    def test_no_merge_train_policy_is_a_noop(self):
        self.enable(POLICY)
        self.normalized = delivery_queue.resolve_policy(self.root)
        ref = self.accepted()
        transport = self.transport()
        self.sync(transport)
        api = self.api([open_pull(head_sha=self.head)])
        self.assertEqual(self.enqueue(ref, api), [])
        self.assertEqual(self.state(ref)['stage'], 'verifying')
        instruction = next(c for c in transport.calls
                           if c['method'] == 'taskWorkbench.deliverInstruction')
        self.assertIs(instruction['params']['mergeTrain'], False)
        result = merge_train_sync.sync(
            self.root, policy=self.normalized, at=self.wall_now,
            forgejo_client=api, train_factory=lambda *a, **k: StubTrain())
        self.assertEqual(result, {'enabled': False})


class GuardTests(Ad8Case):
    def _pending(self, ref):
        transport = self.transport()
        self.sync(transport)
        self.enqueue(ref, self.api([open_pull(head_sha=self.head)]))
        self.assertEqual(self.state(ref)['stage'], 'pending_merge')
        return transport

    def _candidate(self, ref):
        train = self.state(ref)['detail']['mergeTrain']
        return {'taskKey': ref['taskKey'], 'postId': train['postId'],
                'sourceSha': train['sourceSha']}

    def test_guard_allows_only_live_pending_merge(self):
        ref = self.accepted()
        self._pending(ref)
        resolver = lambda: delivery_queue.resolve_policy(self.root)
        guard = merge_train_sync.publish_guard(self.root, resolver)
        candidate = self._candidate(ref)
        self.assertIsNone(guard(candidate))
        # A candidate naming a different postId is stale.
        self.assertEqual(
            guard({**candidate, 'postId': 'auto-evolve:old'}),
            'delivery_candidate_stale')
        # Non-auto-evolve candidates carry no taskKey: the train's own checks
        # apply and the guard does not interfere.
        self.assertIsNone(guard({'postId': 'forgejo:pr:3'}))

    def test_guard_refuses_after_policy_revocation(self):
        ref = self.accepted()
        self._pending(ref)
        guard = merge_train_sync.publish_guard(
            self.root, lambda: delivery_queue.resolve_policy(self.root))
        candidate = self._candidate(ref)
        self.assertIsNone(guard(candidate))
        revoked = policy_doc()
        revoked['allow']['merge'] = False
        self.enable(revoked)
        self.assertEqual(guard(candidate), 'delivery_merge_revoked')
        # Removing the whole block refuses the same way.
        self.enable(POLICY)
        self.assertEqual(guard(candidate), 'delivery_merge_revoked')

    def test_guard_refuses_once_request_left_pending_merge(self):
        ref = self.accepted()
        self._pending(ref)
        guard = merge_train_sync.publish_guard(
            self.root, lambda: delivery_queue.resolve_policy(self.root))
        candidate = self._candidate(ref)
        state = self.state(ref)
        delivery_queue.advance_delivery(
            self.root, ref['taskKey'],
            generation=state['generation'],
            op_key=state['lease']['opKey'], stage='blocked',
            error='probe', next_check_at=self.wall_now + 1,
            at=self.wall_now)
        self.assertEqual(guard(candidate), 'delivery_not_pending_merge')


class WriteBackTests(Ad8Case):
    def _enqueued(self, ref):
        transport = self.transport()
        self.sync(transport)
        self.enqueue(ref, self.api([open_pull(head_sha=self.head)]))
        self.assertEqual(self.state(ref)['stage'], 'pending_merge')
        return transport

    def test_merge_ok_records_delivery_and_closes_out_delivered(self):
        self.write_attempt_archive()
        ref = self.accepted()
        transport = self._enqueued(ref)
        self.merge_ok(ref)
        result = self.sync_train(api=self.api())
        self.assertEqual(result['settled'], [ref['taskKey']])
        self.assertEqual(self.state(ref)['stage'], 'merged')
        # The proven merge fact is a real task record, not a journal claim.
        records = [e for e in lifecycle._events(
            self.root / 'ledger' / 'tasks' / ref['taskKey'])
            if e.get('kind') == 'task-record'
            and e.get('recordType') == 'delivery']
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]['record']['commit'], MERGE_SHA)
        # Next sweep: the merged request is claimed for the AD5 closeout.
        outcome = self.sync(transport)
        closeouts = outcome.get('closeouts') or []
        self.assertEqual(closeouts[0]['state'], 'delivered', closeouts)
        self.assertEqual(self.state(ref)['stage'], 'delivered')

    def test_merge_fail_blocks_with_backoff_never_closing(self):
        ref = self.accepted()
        delivered_history(self.root)
        transport = self._enqueued(ref)
        candidates = merge_train_sync.pending_candidates(self.root, limit=1)
        self.assertEqual([c['taskKey'] for c in candidates], [ref['taskKey']])
        self.merge_fail(ref, reason='forgejo_merge_rejected')
        result = self.sync_train(api=self.api())
        self.assertEqual(result['blocked'],
                         [{'taskKey': ref['taskKey'],
                           'code': 'forgejo_merge_rejected'}])
        state = self.state(ref)
        self.assertEqual(state['stage'], 'blocked')
        self.assertEqual(state['lastError']['code'],
                         'forgejo_merge_rejected')
        self.assertEqual(state['nextCheckAt'],
                         self.wall_now + merge_train_sync.BACKOFF_MS)
        # Operator retry requeues the SAME request; the stale postId's
        # terminal record cannot re-block the new generation.
        retried = delivery_queue.retry_delivery(
            self.root, ref['taskKey'], at=self.wall_now)
        self.assertTrue(retried['retried'])
        # A blocked request never reaches closeout: no evidence archive, no
        # workspace archive, no delivered marks — merge/conflict outcomes
        # cannot trigger archiving behind the train's back.
        retried_state = self.state(ref)
        self.assertEqual(retried_state['stage'], 'pending')
        outcome = self.sync(transport)
        self.assertFalse(outcome.get('closeouts'))
        self.assertFalse([c for c in transport.calls
                          if c['method'] == 'worktree.set'])
        self.assertFalse([e for e in self.closeout(ref)
                          if e.get('op') == 'mark'
                          and e.get('section') in ('evidence', 'workspace')])

    def test_merge_conflict_blocks(self):
        ref = self.accepted()
        self._enqueued(ref)
        self.journal_append({
            'type': 'merge_conflict', 'postId': self.post_id(ref),
            'sourceSha': self.head, 'reason': 'rebase_conflict',
            'taskKey': ref['taskKey']})
        result = self.sync_train(api=self.api())
        self.assertEqual(result['blocked'][0]['code'], 'rebase_conflict')
        self.assertEqual(self.state(ref)['stage'], 'blocked')

    def test_pr_closed_unmerged_blocks(self):
        ref = self.accepted()
        self._enqueued(ref)
        api = self.api(closed={'index': 7, 'state': 'closed',
                               'merged': False})
        result = self.sync_train(api=api)
        self.assertEqual(result['blocked'][0]['code'], 'pr_closed_unmerged')
        self.assertEqual(self.state(ref)['stage'], 'blocked')

    def test_unmatched_post_id_is_ignored(self):
        ref = self.accepted()
        self._enqueued(ref)
        # A journal outcome for a different generation/postId must not touch
        # this request.
        self.journal_append({
            'type': 'merge_ok', 'postId': 'auto-evolve:stale:1:' + self.head,
            'sourceSha': self.head, 'newMainSha': MERGE_SHA,
            'taskKey': ref['taskKey']})
        result = self.sync_train(api=self.api())
        self.assertEqual(result['settled'], [])
        self.assertEqual(self.state(ref)['stage'], 'pending_merge')

    def test_sync_runs_enqueue_train_and_settle_in_order(self):
        ref = self.accepted()
        transport = self.transport()
        self.sync(transport)
        api = self.api([open_pull(head_sha=self.head)])
        train = StubTrain({'merged': 1})
        # The postId the enqueue inside this very sync will mint is
        # deterministic (task + requestKey + generation + head sha), so the
        # journal outcome can be seeded before the sweep runs.
        pid = merge_train_sync._post_id(
            ref['taskKey'], self.state(ref), self.head)
        self.journal_append({
            'type': 'merge_ok', 'postId': pid, 'sourceSha': self.head,
            'newMainSha': MERGE_SHA, 'via': 'forgejo_merge',
            'prIndex': 7, 'taskKey': ref['taskKey']})
        result = self.sync_train(api=api, train=train)
        self.assertEqual(result['enqueued'], [ref['taskKey']])
        self.assertEqual(train.ticks, 1)
        self.assertTrue(train.closed)
        self.assertEqual(result['settled'], [ref['taskKey']])
        self.assertEqual(self.state(ref)['stage'], 'merged')
        factory = result['_factory_calls'][0]
        self.assertEqual(factory['api'], api)
        self.assertTrue(callable(factory['guard']))
        self.assertEqual(factory['block']['stateDir'],
                         str(self.train_state))

    def test_train_error_is_isolated_from_queue_writes(self):
        ref = self.accepted()
        transport = self.transport()
        self.sync(transport)
        api = self.api()
        train = StubTrain(error=RuntimeError('boom'))
        result = self.sync_train(api=api, train=train)
        self.assertEqual(result['train'], {'error': 'RuntimeError'})
        self.assertEqual(self.state(ref)['stage'], 'verifying')

    def test_sync_builds_client_from_plan_and_bearer_when_not_injected(self):
        # Regression: sync()'s ``forgejo_client`` parameter must not shadow
        # the module-level builder — the tick calls sync() without it, and a
        # shadowed name turned every sweep into a TypeError.
        bearer = Path(self.tmp2.name) / 'forgejo.token'
        bearer.write_text('token-123\n', encoding='utf-8')
        bearer.chmod(0o600)
        plan = json.loads(self.plan_path.read_text(encoding='utf-8'))
        plan['integration']['forgejo'] = {
            'apiUrl': 'http://127.0.0.1:9', 'repository': 'example/project'}
        self.plan_path.write_text(json.dumps(plan), encoding='utf-8')
        self.mt_policy['mergeTrain']['bearerFile'] = str(bearer)
        self.enable(self.mt_policy)
        self.normalized = delivery_queue.resolve_policy(self.root)
        train = StubTrain({'merged': 0})
        built = []

        def factory(block, root, *, api, guard, plan):
            built.append(api)
            return train

        result = merge_train_sync.sync(
            self.root, policy=self.normalized, at=self.wall_now,
            train_factory=factory)
        self.assertTrue(result['enabled'])
        self.assertNotIn('error', result)
        self.assertNotIn('settleError', result)
        self.assertEqual(result['enqueued'], [])
        self.assertEqual(result['train'], {'merged': 0})
        self.assertEqual(train.ticks, 1)
        self.assertIsInstance(built[0], ForgejoClient)

    def test_archive_after_closeout_uses_staged_pr_url(self):
        # AC #3: allow.archiveAfter on the pending_merge -> merged -> AD5
        # closeout path archives the workspace once, and the pr section is
        # 'recorded' from the enqueue-time PR URL (the journal probe carries
        # only the merge commit).
        policy = policy_doc()
        policy['allow']['archiveAfter'] = True
        policy['mergeTrain'] = {'plan': str(self.plan_path),
                                'stateDir': str(self.train_state)}
        self.enable(policy)
        self.normalized = delivery_queue.resolve_policy(self.root)
        self.write_attempt_archive()
        ref = self.accepted()
        transport = self.transport()
        self.sync(transport)
        self.enqueue(ref, self.api([open_pull(head_sha=self.head)]))
        self.assertEqual(self.state(ref)['stage'], 'pending_merge')
        self.merge_ok(ref)
        result = self.sync_train(api=self.api())
        self.assertEqual(result['settled'], [ref['taskKey']])
        outcome = self.sync(transport)
        closeouts = outcome.get('closeouts') or []
        self.assertEqual(closeouts[0]['state'], 'delivered', closeouts)
        marks = {e.get('section'): e.get('value')
                 for e in self.closeout(ref) if e.get('op') == 'mark'}
        self.assertEqual(marks['pr']['state'], 'recorded')
        self.assertEqual(marks['pr']['url'],
                         'https://forgejo.example/example/project/pulls/7')
        sets = [c for c in transport.calls if c['method'] == 'worktree.set']
        self.assertEqual(len(sets), 1)
        self.assertIs(sets[0]['params']['isArchived'], True)


class GitHubSyncTests(Ad8Case):
    def test_sync_github_plan_reaches_real_merge_train(self):
        # #747: plan.integration.github selects the gh-api provider end to end —
        # enqueue through list_open_pulls, real MergeTrain publish through PUT
        # .../merge, then journal write-back to merged.
        plan = json.loads(self.plan_path.read_text(encoding='utf-8'))
        plan['integration']['github'] = {'repository': 'example/project'}
        self.plan_path.write_text(json.dumps(plan), encoding='utf-8')
        self.train_state.chmod(0o700)
        pull = {'number': 7, 'title': 'feature-x', 'state': 'open',
                'merged_at': None,
                'html_url': 'https://github.com/example/project/pull/7',
                'head': {'ref': 'feature-x', 'sha': self.head,
                         'repo': {'full_name': 'example/project'}},
                'base': {'ref': 'main'}}

        seen_messages = []

        def runner(argv, *, env, timeout):
            self.assertEqual(env.get('GH_PROMPT_DISABLED'), '1')
            endpoint = argv[2]
            method = argv[argv.index('--method') + 1]
            fields = {}
            for i, arg in enumerate(argv):
                if arg == '-f' and i + 1 < len(argv):
                    key, value = argv[i + 1].split('=', 1)
                    fields[key] = value
            if method == 'GET' and endpoint.startswith(
                    '/repos/example/project/pulls?'):
                return subprocess.CompletedProcess(argv, 0, json.dumps([pull]), '')
            if method == 'PUT' and endpoint == \
                    '/repos/example/project/pulls/7/merge':
                self.assertEqual(fields['merge_method'], 'merge')
                self.assertEqual(fields['sha'], self.head)
                message = fields['commit_title'] + '\n\n' + \
                    fields.get('commit_message', '')
                seen_messages.append(message)
                self._run('fetch', '-q', 'origin')
                self._run('checkout', '-q', '--detach', 'origin/main')
                self._run('-c', 'user.email=github@example.invalid',
                          '-c', 'user.name=github',
                          'merge', '--no-ff', '-q', '-m', message, self.head)
                self._run('push', '-q', 'origin', 'HEAD:refs/heads/main')
                pull['state'] = 'closed'
                pull['merged_at'] = '2024-01-01T00:00:00Z'
                return subprocess.CompletedProcess(
                    argv, 0, json.dumps({'merged': True}), '')
            return subprocess.CompletedProcess(
                argv, 1, '', 'gh: not found (HTTP 404)')

        client = GitHubPrClient('example/project', runner=runner)
        ref = self.accepted()
        transport = self.transport()
        self.sync(transport)
        self.assertEqual(self.state(ref)['stage'], 'verifying')

        result = merge_train_sync.sync(
            self.root, policy=self.normalized, at=self.wall_now,
            pr_client=client)
        self.assertEqual(result.get('enqueued'), [ref['taskKey']])
        self.assertNotIn('error', result.get('train') or {})
        self.assertEqual((result.get('train') or {}).get('merged'), 1)
        self.assertEqual(result.get('settled'), [ref['taskKey']])
        self.assertEqual(self.state(ref)['stage'], 'merged')
        merges = [json.loads(line) for line in
                  (self.train_state / 'integrator.jsonl')
                  .read_text().splitlines() if line.strip()]
        merge_ok = [r for r in merges if r.get('type') == 'merge_ok']
        self.assertEqual(merge_ok[-1]['via'], 'github_merge')
        self.assertIn('Peer-Source-Sha: ' + self.head, seen_messages[-1])


if __name__ == '__main__':
    unittest.main()
