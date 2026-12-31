"""Issue #752: Forgejo/Gitea issue provider for auto-evolve.

A real local HTTP server plays the Forgejo API (same pattern as
test_peer_integrator_forgejo); Orca RPCs are faked at the transport seam.
No live Forgejo, no GitHub, no token ever leaves the bearer file.
"""
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import auto_evolve_issue_source as issue_source
import auto_evolve_plan as planner
import auto_evolve_reconcile as reconcile
import auto_evolve_tick as tick
from peer_swarm.forgejo import ForgejoClient

SCRIPTS = Path(__file__).resolve().parents[2] / 'skills' / 'auto-evolve' / 'scripts'
sys.path.insert(0, str(SCRIPTS))
import plan as plan_entry  # noqa: E402
import rpc as rpc_entry  # noqa: E402

TOKEN = 'gitea-test-token-752'
REPOSITORY = 'example/project'


def _issue(number, **overrides):
    row = {'number': number, 'title': 'Issue %d' % number,
           'body': 'Acceptance:\n- done', 'state': 'open',
           'labels': [{'id': number * 10, 'name': 'agent-ready'}],
           'assignees': [], 'created_at': '2026-01-01T00:00:00Z',
           'html_url': 'http://x/%s/issues/%d' % (REPOSITORY, number)}
    row.update(overrides)
    return row


def _pull(number, branch='feature/x', **overrides):
    row = {'number': number, 'title': 'PR %d' % number, 'body': 'fixes #1',
           'state': 'open', 'merged': False,
           'head': {'ref': branch, 'sha': 'a' * 40,
                    'repo': {'full_name': REPOSITORY}},
           'base': {'ref': 'main', 'repo': {'full_name': REPOSITORY}},
           'html_url': 'http://x/%s/pulls/%d' % (REPOSITORY, number)}
    row.update(overrides)
    return row


class _Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    @property
    def app(self):
        return self.server.app  # type: ignore[attr-defined]

    def _reply(self, status, payload=None):
        body = b'' if payload is None else json.dumps(payload).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _authorized(self):
        header = self.headers.get('Authorization', '')
        return header == 'token ' + TOKEN

    def do_GET(self):  # noqa: N802
        if not self._authorized():
            return self._reply(401, {'message': 'unauthorized'})
        parts = urlparse(self.path)
        prefix = '/api/v1/repos/%s' % REPOSITORY
        query = parse_qs(parts.query)
        if parts.path == prefix + '/issues':
            state = (query.get('state') or ['open'])[0]
            rows = [row for row in self.app.issues.values()
                    if row.get('state') == state]
            page = int((query.get('page') or ['1'])[0])
            limit = int((query.get('limit') or ['50'])[0])
            start = (page - 1) * limit
            return self._reply(200, rows[start:start + limit])
        if parts.path.startswith(prefix + '/issues/') and parts.path.endswith('/comments'):
            number = int(parts.path[len(prefix) + len('/issues/'):-len('/comments')])
            return self._reply(200, self.app.comments.get(number, []))
        if parts.path.startswith(prefix + '/issues/'):
            try:
                number = int(parts.path.rsplit('/', 1)[1])
            except ValueError:
                return self._reply(404, {'message': 'not found'})
            row = self.app.issues.get(number)
            if row is None:
                return self._reply(404, {'message': 'not found'})
            if self.app.fail_detail == number:
                return self._reply(500, {'message': 'boom'})
            return self._reply(200, row)
        if parts.path == prefix + '/pulls':
            state = (query.get('state') or ['open'])[0]
            rows = [row for row in self.app.pulls.values()
                    if state == 'all' or row.get('state') == state]
            page = int((query.get('page') or ['1'])[0])
            limit = int((query.get('limit') or ['50'])[0])
            start = (page - 1) * limit
            return self._reply(200, rows[start:start + limit])
        if parts.path.startswith(prefix + '/pulls/'):
            try:
                number = int(parts.path.rsplit('/', 1)[1])
            except ValueError:
                return self._reply(404, {'message': 'not found'})
            row = self.app.pulls.get(number)
            return self._reply(200, row) if row else self._reply(404, {'message': 'not found'})
        if parts.path == prefix + '/labels':
            return self._reply(200, self.app.labels)
        return self._reply(404, {'message': 'not found'})

    def do_PUT(self):  # noqa: N802
        if not self._authorized():
            return self._reply(401, {'message': 'unauthorized'})
        parts = urlparse(self.path)
        prefix = '/api/v1/repos/%s/issues/' % REPOSITORY
        if parts.path.startswith(prefix) and parts.path.endswith('/labels'):
            length = int(self.headers.get('Content-Length') or 0)
            try:
                body = json.loads(self.rfile.read(length) or b'{}')
            except ValueError:
                return self._reply(400, {'message': 'bad json'})
            self.app.label_writes.append((parts.path, body))
            return self._reply(200, [])
        return self._reply(404, {'message': 'not found'})

    def log_message(self, *args):
        pass


class _App:
    def __init__(self):
        self.issues = {}
        self.pulls = {}
        self.comments = {}
        self.labels = []
        self.label_writes = []
        self.fail_detail = None


class IssueSourceCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.app = _App()
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), _Handler)
        self.server.app = self.app
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       kwargs={'poll_interval': 0.05}, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.server_close)
        self.api_url = 'http://127.0.0.1:%d' % self.server.server_address[1]
        self.bearer = self.root / 'bearer'
        self.bearer.write_text(TOKEN + '\n')
        os.chmod(self.bearer, 0o600)
        self.state_dir = self.root / 'state'
        self.state_dir.mkdir()

    def authorization(self, **overrides):
        doc = {
            'repo': 'id:repo-gitea',
            'providerIdentity': {'provider': 'gitea', 'host': '127.0.0.1',
                                 'owner': 'example', 'repo': 'project'},
            'labels': ['agent-ready'],
            'forgejo': {'apiUrl': self.api_url, 'repository': REPOSITORY,
                        'bearerFile': str(self.bearer)},
        }
        doc.update(overrides)
        path = self.root / 'authorization.json'
        path.write_text(json.dumps(doc))
        return path

    def args(self, auth_path):
        return SimpleNamespace(
            authorization_file=str(auth_path), limit=30, page=1,
            details_limit=30, pr_limit=10, worktree_limit=50,
            state_dir=str(self.state_dir), metadata='meta',
            runtime_id='rt', timeout=10)

    def transport(self, metadata, runtime_id, method, params, timeout):
        if method == 'status.get':
            return {'ok': True, 'result': {'capabilities': []}}
        if method == 'worktree.list':
            return {'ok': True, 'result': {'worktrees': [], 'truncated': False,
                                           'totalCount': 0}}
        if method == 'agent.quota.recommend':
            now = int(time.time() * 1000)
            return {'ok': True, 'result': {
                'schemaVersion': 1, 'decisionId': 'd', 'decidedAt': now - 1000,
                'mode': 'auto', 'taskTier': 'standard',
                'selectedCandidateId': 'a',
                'rankedCandidates': [
                    {'candidateId': 'a', 'agent': 'pi', 'profile': 'default',
                     'modelId': 'm', 'poolId': 'pool', 'eligible': True,
                     'skipReasons': [], 'summary': 'best'}],
                'poolSnapshots': {'pool': {
                    'poolId': 'pool', 'observedAt': now - 1000,
                    'source': 'live_quota', 'isStale': False,
                    'activeInFlight': 0,
                    'admission': {'status': 'admitted'},
                    'primaryWindow': None, 'secondaryWindow': None}}}}
        raise AssertionError('unexpected rpc ' + method)

    def collect(self, auth_path=None, **overrides):
        path = auth_path or self.authorization(**overrides)
        return plan_entry.collect_snapshot(
            self.args(path), self.transport,
            clock=time.time, state_dir=self.state_dir)

    # ------------------------------------------------------------- collect

    def test_collect_normalizes_and_plan_recommends(self):
        self.app.issues = {1: _issue(1), 2: _issue(2, labels=[])}
        snapshot = self.collect()
        self.assertEqual([row['number'] for row in snapshot['issues']], [1, 2])
        first = snapshot['issues'][0]
        self.assertEqual(first['labels'], ['agent-ready'])
        self.assertTrue(first['url'].startswith(self.api_url + '/example/project/issues/1'))
        self.assertNotIn(TOKEN, json.dumps(snapshot))
        self.assertNotIn(TOKEN, json.dumps(snapshot['authorization']))
        plan = planner.build_plan(snapshot)
        self.assertEqual(plan['recommended']['issue'], 1)

    def test_state_filter_and_pull_linkage(self):
        self.app.issues = {1: _issue(1), 9: _issue(9, state='closed')}
        self.app.pulls = {7: _pull(7, body='fixes #1')}
        snapshot = self.collect()
        self.assertEqual([row['number'] for row in snapshot['issues']], [1])
        self.assertEqual(snapshot['pullRequests'][0]['linkedIssues'], [1])
        plan = planner.build_plan(snapshot)
        item = next(row for row in plan['items'] if row['issue'] == 1)
        self.assertEqual(item['state'], 'excluded')
        self.assertIn('existing_pull_request',
                      [r['code'] for r in item['reasons']])

    def test_dependency_refresh_unblocks_closed_prerequisite(self):
        self.app.issues = {1: _issue(1, body='Depends on #2\n\nAcceptance:\n- done')}
        self.app.issues[2] = _issue(2, state='closed')
        # A closed issue stays out of the open listing; the refresh probes it.
        snapshot = self.collect()
        self.assertEqual(planner.parse_dependencies(snapshot['issues'][0]['body']), [2])
        self.assertEqual(snapshot.get('dependencyRefresh', {}).get('refreshed'), 1)
        plan = planner.build_plan(snapshot)
        self.assertEqual(plan['recommended']['issue'], 1)

    def test_auth_and_transport_failures_block_loudly(self):
        self.app.issues = {1: _issue(1)}
        bad = self.authorization(forgejo={
            'apiUrl': self.api_url + '-dead', 'repository': REPOSITORY,
            'bearerFile': str(self.bearer)})
        with self.assertRaises(plan_entry.RpcError) as ctx:
            plan_entry.collect_snapshot(self.args(bad), self.transport,
                                        clock=time.time,
                                        state_dir=self.state_dir)
        self.assertEqual(ctx.exception.code, 'forgejo_api_unreachable')

        doc = json.loads(bad.read_text())
        doc['forgejo']['apiUrl'] = self.api_url
        bad.write_text(json.dumps(doc))
        self.app.issues.clear()
        # Force every API call to 401 by breaking the token file content path:
        # point bearerFile at a different-owner-permission file is covered in
        # config tests; here simulate auth refusal via a second server flag.
        self.app_auth_fail = True
        original = _Handler._authorized
        _Handler._authorized = lambda self: False
        try:
            with self.assertRaises(plan_entry.RpcError) as ctx:
                plan_entry.collect_snapshot(self.args(bad), self.transport,
                                            clock=time.time,
                                            state_dir=self.state_dir)
        finally:
            _Handler._authorized = original
        self.assertEqual(ctx.exception.code, 'forgejo_api_auth')

    def test_dependency_probe_auth_failure_propagates(self):
        self.app.issues = {1: _issue(1, body='Depends on #2\n\nAcceptance:\n- done')}
        self.app.issues[2] = _issue(2, state='closed')
        original = _Handler._authorized
        _Handler._authorized = lambda self: False
        try:
            with self.assertRaises(plan_entry.RpcError) as ctx:
                self.collect()
        finally:
            _Handler._authorized = original
        self.assertEqual(ctx.exception.code, 'forgejo_api_auth')

    def test_single_issue_404_probe_stays_unverified(self):
        self.app.issues = {1: _issue(1, body='Depends on #77\n\nAcceptance:\n- done')}
        snapshot = self.collect()
        refresh = snapshot.get('dependencyRefresh') or {}
        self.assertEqual(refresh.get('failed'), 1)
        plan = planner.build_plan(snapshot)
        row = next(item for item in plan['items'] if item['issue'] == 1)
        self.assertEqual(row['state'], 'waiting')

    # ------------------------------------------------------- config/validate

    def test_forgejo_config_is_strict(self):
        auth = self.authorization()
        doc = json.loads(auth.read_text())
        doc['forgejo'] = None
        auth.write_text(json.dumps(doc))
        with self.assertRaises(plan_entry.RpcError) as ctx:
            self.collect(auth)
        self.assertEqual(ctx.exception.code, 'forgejo_config_required')

        for bad in ({'apiUrl': self.api_url, 'repository': REPOSITORY,
                     'bearerFile': str(self.bearer), 'token': 'plaintext'},
                    {'apiUrl': 'https://evil.example.com', 'repository': REPOSITORY,
                     'bearerFile': str(self.bearer)},
                    {'apiUrl': self.api_url, 'repository': 'other/repo',
                     'bearerFile': str(self.bearer)},
                    {'apiUrl': self.api_url, 'repository': REPOSITORY}):
            doc['forgejo'] = bad
            auth.write_text(json.dumps(doc))
            with self.assertRaises(plan_entry.RpcError):
                self.collect(auth)

    def test_github_authorization_never_sees_forgejo_key(self):
        auth = self.authorization(
            providerIdentity={'provider': 'github', 'host': 'github.com',
                              'owner': 'example', 'repo': 'project'},
            query='is:issue is:open', forgejo={'apiUrl': self.api_url,
                                              'repository': REPOSITORY,
                                              'bearerFile': str(self.bearer)})
        snapshot_doc = {'authorization': json.loads(auth.read_text())}
        normalized = planner._normalize_authorization(snapshot_doc['authorization'])
        self.assertNotIn('forgejo', normalized)

    # ------------------------------------------------------------- rpc

    def _create_params(self, provider='gitea', url=None):
        identity = {'provider': provider, 'host': '127.0.0.1',
                    'owner': 'example', 'repo': 'project'}
        if provider == 'github':
            identity = {'provider': 'github', 'host': 'github.com',
                        'owner': 'example', 'repo': 'project'}
        number = 5
        item_url = url or ('http://127.0.0.1:9/example/project/issues/5'
                           if provider == 'gitea'
                           else 'https://github.com/example/project/issues/5')
        return {
            'repo': 'id:repo-x', 'name': 'issue-5-abc', 'baseBranch': 'a' * 40,
            'linkedIssue': number,
            'linkedWorkItem': {'provider': provider, 'type': 'issue',
                               'repoId': 'repo-x', 'number': number,
                               'title': 'T', 'url': item_url},
            'linkedTaskSourceContext': {
                'kind': 'task-source', 'provider': provider, 'hostId': 'local',
                'repoId': 'repo-x', 'projectId': 'p',
                'providerIdentity': identity},
            'startupAgent': 'pi', 'startupPrompt': 'do it',
            'clientMutationId': 'm', 'noParent': True,
            'setupDecision': 'skip', 'activate': False,
        }

    def test_rpc_validate_accepts_gitea_and_rejects_mismatch(self):
        rpc_entry.validate('worktree.create', self._create_params('gitea'))
        rpc_entry.validate('worktree.create', self._create_params('github'))
        # provider disagreement between item/context/identity refuses
        params = self._create_params('gitea')
        params['linkedTaskSourceContext']['provider'] = 'github'
        with self.assertRaises(rpc_entry.RpcError):
            rpc_entry.validate('worktree.create', params)
        # wrong host or path shape refuses
        params = self._create_params('gitea',
                                     url='http://127.0.0.1:9/other/project/issues/5')
        with self.assertRaises(rpc_entry.RpcError):
            rpc_entry.validate('worktree.create', params)
        params = self._create_params('gitea',
                                     url='http://127.0.0.1:9/example/project/pulls/5')
        with self.assertRaises(rpc_entry.RpcError):
            rpc_entry.validate('worktree.create', params)
        # subpath prefix is allowed (gitea-links.ts contract)
        params = self._create_params(
            'gitea', url='http://127.0.0.1:9/gitea/example/project/issues/5')
        rpc_entry.validate('worktree.create', params)

    # ------------------------------------------------- tick/reconcile seams

    def test_create_params_stamps_gitea_provider(self):
        request = {'issue': 5, 'repo': 'id:repo-x', 'attemptId': 'a' * 32,
                   'providerIdentity': {'provider': 'gitea', 'host': 'h',
                                        'owner': 'o', 'repo': 'r'},
                   'title': 'T', 'url': 'http://h/o/r/issues/5',
                   'agent': 'pi'}
        auth = {'repo': 'id:repo-x', 'deadlineAt': 10 ** 15, 'budget': None}
        config = {'projectId': 'p', 'baseBranch': 'b' * 40,
                  'workDir': str(self.root / 'w'),
                  'archiveDir': str(self.root / 'a'),
                  'startupAgent': 'pi', 'startupPrompt': 'prompt', 'facts': {}}
        (self.root / 'w').mkdir()
        (self.root / 'a').mkdir()
        params = tick.create_params(request, auth, config)
        self.assertEqual(params['linkedWorkItem']['provider'], 'gitea')
        self.assertEqual(params['linkedTaskSourceContext']['provider'], 'gitea')
        rpc_entry.validate('worktree.create', params)

    def test_reconcile_bound_is_provider_scoped(self):
        request = {'repo': 'id:repo-x', 'issue': 5,
                   'providerIdentity': {'provider': 'gitea', 'host': 'h',
                                        'owner': 'o', 'repo': 'r'}}
        tree = {'repoId': 'repo-x',
                'linkedWorkItem': {'provider': 'github', 'type': 'issue',
                                   'repoId': 'repo-x', 'number': 5},
                'linkedTaskSourceContext': {'repoId': 'repo-x', 'provider': 'github',
                                             'hostId': 'local',
                                             'providerIdentity': request['providerIdentity']}}
        self.assertFalse(reconcile.bound(tree, request))
        tree['linkedWorkItem']['provider'] = 'gitea'
        tree['linkedTaskSourceContext']['provider'] = 'gitea'
        self.assertTrue(reconcile.bound(tree, request))

    # ------------------------------------------------------- delivery policy

    def test_delivery_policy_forgejo_block(self):
        import auto_evolve_delivery_policy as delivery_policy
        policy = delivery_policy.normalize_policy({
            'schemaVersion': 1, 'enabled': True,
            'forgejo': {'apiUrl': self.api_url, 'repository': REPOSITORY,
                        'bearerFile': str(self.bearer)}})
        self.assertEqual(policy['forgejo']['repository'], REPOSITORY)
        plain = delivery_policy.normalize_policy({'schemaVersion': 1})
        self.assertNotIn('forgejo', plain)
        with self.assertRaises(delivery_policy.DeliveryPolicyError):
            delivery_policy.normalize_policy({
                'schemaVersion': 1,
                'forgejo': {'apiUrl': self.api_url, 'repository': REPOSITORY,
                            'bearerFile': str(self.bearer), 'token': 'x'}})

    def test_forgejo_pull_probes(self):
        import auto_evolve_delivery_launch as delivery_launch
        self.app.pulls = {7: _pull(7)}
        source = issue_source.GiteaSource.for_authorization({
            'providerIdentity': {'provider': 'gitea', 'host': '127.0.0.1',
                                 'owner': 'example', 'repo': 'project'},
            'forgejo': {'apiUrl': self.api_url, 'repository': REPOSITORY,
                        'bearerFile': str(self.bearer)}})
        matches = delivery_launch._forgejo_open_prs(source, 'feature/x')
        self.assertEqual(len(matches), 1)
        self.assertEqual(matches[0]['number'], 7)
        self.assertIn('/example/project/pulls/7', matches[0]['url'])
        view = delivery_launch._forgejo_pull_view(source, 7)
        self.assertEqual(view['state'], 'OPEN')
        self.assertEqual(view['baseRefName'], 'main')
        self.assertEqual(view['headRefOid'], 'a' * 40)
        self.assertEqual(view['headRepository']['nameWithOwner'], REPOSITORY)
        self.assertEqual(delivery_launch._forgejo_open_prs(source, 'nope'), [])

    def test_pull_view_uses_head_repo_not_base_for_fork_check(self):
        import auto_evolve_delivery_launch as delivery_launch
        self.app.pulls = {7: _pull(
            7, head={'ref': 'feature/x', 'sha': 'b' * 40,
                     'repo': {'full_name': 'fork/project'}})}
        source = issue_source.GiteaSource.for_authorization({
            'providerIdentity': {'provider': 'gitea', 'host': '127.0.0.1',
                                 'owner': 'example', 'repo': 'project'},
            'forgejo': {'apiUrl': self.api_url, 'repository': REPOSITORY,
                        'bearerFile': str(self.bearer)}})
        view = delivery_launch._forgejo_pull_view(source, 7)
        # A fork head must surface its own slug so the provider check refuses.
        self.assertEqual(view['headRepository']['nameWithOwner'],
                         'fork/project')

    def test_issue_item_maps_errors_and_404(self):
        source = issue_source.GiteaSource.for_authorization({
            'providerIdentity': {'provider': 'gitea', 'host': '127.0.0.1',
                                 'owner': 'example', 'repo': 'project'},
            'forgejo': {'apiUrl': self.api_url, 'repository': REPOSITORY,
                        'bearerFile': str(self.bearer)}})
        self.app.issues = {1: _issue(1)}
        item = source.issue_item(1)
        self.assertEqual(item['number'], 1)
        self.assertEqual(item['state'], 'open')
        self.assertIsNone(source.issue_item(404))
        original = _Handler._authorized
        _Handler._authorized = lambda self: False
        try:
            with self.assertRaises(issue_source.IssueSourceError) as ctx:
                source.issue_item(1)
        finally:
            _Handler._authorized = original
        self.assertEqual(ctx.exception.code, 'forgejo_api_auth')


if __name__ == '__main__':
    unittest.main()
