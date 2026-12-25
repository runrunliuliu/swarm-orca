"""Read-only auto-evolve candidate queue and plan (AE-04, AE-06).

Every test is a frozen snapshot plus a fixed `at`; no Orca process, CLI or Agent
starts. `LiveEntryTests` exercise the live entry through `FakeTransport` and
assert that it only names read methods and writes nothing.
"""

import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace

import auto_evolve_plan as planner
from auto_evolve_fixture import delivered_attempt
from auto_evolve_plan_fixture import NOW, authorization, issue, quota, snapshot

SCRIPTS = Path(__file__).resolve().parents[2] / 'skills' / 'auto-evolve' / 'scripts'


def item(plan, number):
    return next(row for row in plan['items'] if row['issue'] == number)


class PlanFilterTests(unittest.TestCase):
    def test_same_priority_fifo_and_priority_order(self):
        plan = planner.build_plan(snapshot(issues=[issue(3), issue(1), issue(2)]))
        self.assertEqual(plan['recommended']['issue'], 1)
        self.assertEqual([row['issue'] for row in plan['items']], [1, 2, 3])
        plan = planner.build_plan(snapshot(issues=[
            issue(3, labels=['agent-ready', 'p1']),
            issue(1, labels=['agent-ready', 'p1']),
            issue(9, labels=['agent-ready', 'p0']),
        ]))
        self.assertEqual(plan['recommended']['issue'], 9)
        self.assertEqual([row['issue'] for row in plan['items']], [9, 1, 3])

    def test_existing_worktree_and_open_pull_request_are_excluded(self):
        plan = planner.build_plan(snapshot(
            issues=[issue(1), issue(2)],
            worktrees=[{'id': 'repo-test::/w/issue-1', 'linkedIssue': 1}],
            pullRequests=[{'number': 10, 'linkedIssues': [1], 'state': 'open'}]))
        self.assertEqual(plan['recommended']['issue'], 2)
        excluded = item(plan, 1)
        self.assertEqual(excluded['state'], 'excluded')
        self.assertIn('already_bound', [reason['code'] for reason in excluded['reasons']])
        self.assertIn('existing_pull_request',
                      [reason['code'] for reason in excluded['reasons']])

    def test_duplicate_candidates_are_reported_once(self):
        plan = planner.build_plan(snapshot(issues=[issue(1), issue(1, title='Duplicate')]))
        self.assertEqual(plan['counts']['authorized'], 1)
        self.assertEqual(plan['counts']['duplicates'], 1)
        self.assertEqual(len(plan['items']), 1)
        self.assertEqual(plan['duplicates'][0]['duplicateOf'], 1)

    def test_open_dependency_waits_and_resolved_dependency_releases(self):
        plan = planner.build_plan(snapshot(
            issues=[issue(1, body='Depends on #2\n\nAcceptance:\n- done'), issue(2)]))
        self.assertEqual(item(plan, 1)['state'], 'waiting')
        self.assertIn('dependency_open', [reason['code'] for reason in item(plan, 1)['reasons']])
        self.assertEqual(plan['recommended']['issue'], 2)
        plan = planner.build_plan(snapshot(
            issues=[issue(1, body='Depends on #2\n\nAcceptance:\n- done')],
            dependencyStates={'2': 'closed'}))
        self.assertEqual(item(plan, 1)['state'], 'eligible')
        self.assertEqual(plan['recommended']['issue'], 1)

    def test_unverified_dependency_waits(self):
        plan = planner.build_plan(snapshot(
            issues=[issue(1, body='Blocked by #99\n\nAcceptance:\n- done')]))
        self.assertEqual(item(plan, 1)['state'], 'waiting')
        self.assertIn('dependency_unverified',
                      [reason['code'] for reason in item(plan, 1)['reasons']])

    def test_acceptance_required_by_default(self):
        plan = planner.build_plan(snapshot(issues=[issue(1, body='No criteria here')]))
        self.assertEqual(item(plan, 1)['state'], 'excluded')
        self.assertIn('acceptance_missing',
                      [reason['code'] for reason in item(plan, 1)['reasons']])

    def test_markdown_acceptance_headings_with_modifiers(self):
        for heading in ('## 建议的验收', '## 共用验收要求',
                        '### 验证命令', '## 验证标准', '## Verification'):
            with self.subTest(heading=heading):
                plan = planner.build_plan(snapshot(
                    issues=[issue(1, body='%s\n- done' % heading)]))
                self.assertEqual(item(plan, 1)['state'], 'eligible')

    def test_acceptance_mentions_outside_headings_do_not_count(self):
        for body in ('', '验收由人工确认后合并。',
                     '## 备注\n这段正文讨论验收流程。'):
            with self.subTest(body=body):
                plan = planner.build_plan(snapshot(issues=[issue(1, body=body)]))
                self.assertEqual(item(plan, 1)['state'], 'excluded')
                self.assertIn('acceptance_missing',
                              [reason['code'] for reason in item(plan, 1)['reasons']])
        plan = planner.build_plan(snapshot(issues=[issue(
            1, title='[Epic] aggregate work',
            body='## 各批验收\n- 第一批完成后再评审')]))
        self.assertEqual(item(plan, 1)['state'], 'excluded')
        self.assertIn('acceptance_missing',
                      [reason['code'] for reason in item(plan, 1)['reasons']])

    def test_chinese_dependency_and_acceptance_heading(self):
        body = '实施范围与验收标准\n- 完成\n\n依赖 #2'
        plan = planner.build_plan(snapshot(issues=[issue(1, body=body), issue(2)]))
        self.assertEqual(item(plan, 1)['state'], 'waiting')
        self.assertIn('dependency_open', [reason['code'] for reason in item(plan, 1)['reasons']])
        plan = planner.build_plan(snapshot(
            issues=[issue(1, body=body)], dependencyStates={'2': 'closed'}))
        self.assertEqual(item(plan, 1)['state'], 'eligible')
        self.assertEqual(plan['recommended']['issue'], 1)

    def test_excluded_and_missing_labels(self):
        plan = planner.build_plan(snapshot(issues=[
            issue(1, labels=['agent-ready', 'blocked']),
            issue(2, labels=['other']),
        ]))
        self.assertEqual(item(plan, 1)['state'], 'excluded')
        self.assertIn('excluded_label', [reason['code'] for reason in item(plan, 1)['reasons']])
        self.assertEqual(item(plan, 2)['state'], 'excluded')
        self.assertIn('missing_label', [reason['code'] for reason in item(plan, 2)['reasons']])

    def test_unread_detail_waits_instead_of_failing_acceptance(self):
        plan = planner.build_plan(snapshot(issues=[issue(1, body=None, detailUnavailable=True)]))
        reasons = [reason['code'] for reason in item(plan, 1)['reasons']]
        self.assertEqual(item(plan, 1)['state'], 'waiting')
        self.assertIn('detail_unavailable', reasons)
        self.assertNotIn('acceptance_missing', reasons)

    def test_archived_worktree_does_not_exclude(self):
        plan = planner.build_plan(snapshot(worktrees=[
            {'id': 'repo-test::/w/issue-1', 'linkedIssue': 1, 'isArchived': True}]))
        self.assertEqual(item(plan, 1)['state'], 'eligible')

    def test_human_assignment_waits_without_auto_launch(self):
        plan = planner.build_plan(snapshot(issues=[issue(1, assignees=['alice'])]))
        self.assertEqual(item(plan, 1)['state'], 'waiting')
        self.assertEqual(plan['launchable'], 0)
        self.assertIsNone(plan['recommended'])


class PlanQuotaTests(unittest.TestCase):
    def test_expired_snapshot_holds_launch(self):
        plan = planner.build_plan(snapshot(quotaDecision=quota(decidedAt=NOW - 300_001)))
        self.assertEqual(plan['status'], 'blocked')
        self.assertEqual(plan['launchable'], 0)
        self.assertIn('snapshot_expired', [reason['code'] for reason in plan['reasons']])

    def test_manual_activity_hold_yields_zero(self):
        held = quota()
        held['poolSnapshots']['pool']['admission'] = {
            'status': 'held', 'reason': 'manual_activity', 'detail': 'human typing'}
        plan = planner.build_plan(snapshot(quotaDecision=held))
        self.assertEqual(plan['status'], 'waiting')
        self.assertEqual(plan['launchable'], 0)
        self.assertIsNone(plan['recommended'])
        self.assertIn('pool_held', [reason['code'] for reason in plan['agents'][0]['reasons']])

    def test_stale_pool_snapshot_holds_the_candidate(self):
        stale = quota()
        stale['poolSnapshots']['pool']['isStale'] = 1
        plan = planner.build_plan(snapshot(quotaDecision=stale))
        self.assertEqual(plan['launchable'], 0)
        self.assertIn('pool_snapshot_stale',
                      [reason['code'] for reason in plan['agents'][0]['reasons']])

    def test_concurrency_full_yields_zero(self):
        plan = planner.build_plan(snapshot(
            authorization=authorization(
                concurrency={'maxActive': 1, 'currentActive': 1})))
        self.assertEqual(plan['launchable'], 0)
        self.assertIsNone(plan['recommended'])
        self.assertIn('concurrency_full', [reason['code'] for reason in plan['reasons']])

    def test_zero_candidates_is_allowed(self):
        plan = planner.build_plan(snapshot(issues=[]))
        self.assertEqual(plan['status'], 'empty')
        self.assertEqual(plan['launchable'], 0)
        self.assertIsNone(plan['recommended'])
        self.assertEqual(plan['counts']['authorized'], 0)

    def test_quota_decision_must_be_auto(self):
        with self.assertRaisesRegex(planner.PlanError, 'quota_decision_not_auto'):
            planner.build_plan(snapshot(quotaDecision=quota(mode='advisory')))

    def test_null_selection_does_not_self_select_an_agent(self):
        plan = planner.build_plan(snapshot(quotaDecision=quota(selected=None)))
        self.assertEqual(plan['launchable'], 0)
        self.assertIsNone(plan['recommended'])
        self.assertIn('no_admitted_agent', [reason['code'] for reason in plan['reasons']])

    def test_selected_agent_must_be_admitted(self):
        held = quota(selected='a')
        held['poolSnapshots']['pool']['admission'] = {
            'status': 'held', 'reason': 'window_insufficient', 'detail': '5h low'}
        plan = planner.build_plan(snapshot(quotaDecision=held))
        self.assertEqual(plan['launchable'], 0)
        self.assertIsNone(plan['recommended'])
        self.assertIn('no_admitted_agent', [reason['code'] for reason in plan['reasons']])

    def test_worktree_scope_incomplete_blocks(self):
        plan = planner.build_plan(snapshot(coverage={
            'issues': {'truncated': False},
            'pullRequests': {'queried': True},
            'worktrees': {'truncated': True,
                          'hostScope': {'hostIds': [], 'omittedHostIds': ['ssh:box']}},
        }))
        self.assertEqual(plan['status'], 'blocked')
        self.assertEqual(plan['launchable'], 0)
        self.assertIn('worktree_scope_incomplete',
                      [reason['code'] for reason in plan['reasons']])


class PlanExplicitCandidateTests(unittest.TestCase):
    """AE-15: explicit Profile/Model is confirmed by the host, never re-picked."""

    CANDIDATE_A = {'candidateId': 'a', 'agent': 'pi', 'profile': 'default',
                   'modelId': 'model', 'poolId': 'pool'}
    CANDIDATE_B = {'candidateId': 'b', 'agent': 'pi', 'profile': 'other',
                   'modelId': 'model-x', 'poolId': 'pool'}
    # One agent, two named Codex TOML profiles on the same pool.
    PROFILE_A = {'candidateId': 'a', 'agent': 'codex', 'profile': 'alpha',
                 'modelId': 'gpt-x', 'poolId': 'pool'}
    PROFILE_B = {'candidateId': 'b', 'agent': 'codex', 'profile': 'beta',
                 'modelId': 'gpt-y', 'poolId': 'pool'}
    PROFILE_ROWS = [
        {**PROFILE_A, 'eligible': True, 'skipReasons': [], 'summary': 'first'},
        {**PROFILE_B, 'eligible': True, 'skipReasons': [], 'summary': 'second'},
    ]

    def explicit_snapshot(self, candidate=None, decision=None):
        candidate = self.CANDIDATE_A if candidate is None else candidate
        decision = quota(autoEvolveCandidate=dict(candidate)) \
            if decision is None else decision
        return snapshot(
            authorization=authorization(explicitCandidate=dict(candidate)),
            quotaDecision=decision)

    def test_confirmed_explicit_candidate_is_recommended(self):
        plan = planner.build_plan(self.explicit_snapshot())
        self.assertEqual(plan['status'], 'ready')
        self.assertEqual(plan['launchable'], 1)
        recommended = plan['recommended']
        self.assertEqual({key: recommended[key] for key in planner.CANDIDATE_FIELDS},
                         self.CANDIDATE_A)
        self.assertEqual(recommended['selection'], 'explicit')

    def test_explicit_switch_between_profiles_of_one_agent(self):
        # The host ranks the requested path: asking for the beta profile makes
        # the host select candidate b even though the default ranking prefers a.
        switched = quota(selected='b', rankedCandidates=[dict(row) for row in
                                                        self.PROFILE_ROWS])
        switched['autoEvolveCandidate'] = dict(self.PROFILE_B)
        plan = planner.build_plan(snapshot(
            authorization=authorization(explicitCandidate=dict(self.PROFILE_B)),
            quotaDecision=switched))
        self.assertEqual(plan['recommended']['candidateId'], 'b')
        self.assertEqual(plan['recommended']['profile'], 'beta')
        self.assertEqual(plan['recommended']['modelId'], 'gpt-y')
        self.assertEqual(plan['recommended']['selection'], 'explicit')
        default = planner.build_plan(snapshot(quotaDecision=quota(
            selected='a', rankedCandidates=[dict(row) for row in self.PROFILE_ROWS])))
        self.assertEqual(default['recommended']['candidateId'], 'a')
        self.assertEqual(default['recommended']['profile'], 'alpha')
        self.assertNotIn('selection', default['recommended'])

    def test_missing_echo_is_unsupported_not_a_fallback(self):
        decision = quota()  # old host: no autoEvolveCandidate on the result
        plan = planner.build_plan(snapshot(
            authorization=authorization(explicitCandidate=dict(self.CANDIDATE_A)),
            quotaDecision=decision))
        self.assertEqual(plan['launchable'], 0)
        self.assertIsNone(plan['recommended'])
        self.assertIn('explicit_candidate_unsupported',
                      [reason['code'] for reason in plan['reasons']])

    def test_explicit_mismatch_is_refused_without_a_repick(self):
        # An echo of a different candidate than authorized, or an echo that
        # matches the request while the admitted selection is another row:
        # the explicit path is not confirmed either way.
        cases = (
            (dict(self.CANDIDATE_A),
             quota(autoEvolveCandidate=dict(self.CANDIDATE_B))),
            (dict(self.CANDIDATE_B),
             {**quota(selected='a'),
              'autoEvolveCandidate': dict(self.CANDIDATE_B)}),
        )
        for explicit, decision in cases:
            with self.subTest(selected=decision['selectedCandidateId']):
                plan = planner.build_plan(snapshot(
                    authorization=authorization(explicitCandidate=explicit),
                    quotaDecision=decision))
                self.assertEqual(plan['launchable'], 0)
                self.assertIsNone(plan['recommended'])
                self.assertIn('explicit_candidate_mismatch',
                              [reason['code'] for reason in plan['reasons']])

    def test_echoed_explicit_with_null_selection_reports_the_real_hold(self):
        # Issue #302: a host that echoes the accepted candidate but admits no
        # row must surface the admission reasons, not claim the host lacks
        # AE-15 support or that the echo mismatched.
        decision = quota(selected=None, autoEvolveCandidate=dict(self.CANDIDATE_A))
        decision['rankedCandidates'][0].update(
            eligible=False, skipReasons=['pool_admission_held'], summary='held')
        decision['poolSnapshots']['pool']['admission'] = {
            'status': 'held', 'reason': 'manual_activity', 'detail': 'typing'}
        plan = planner.build_plan(snapshot(
            authorization=authorization(explicitCandidate=dict(self.CANDIDATE_A)),
            quotaDecision=decision))
        codes = [reason['code'] for reason in plan['reasons']]
        self.assertNotIn('explicit_candidate_unsupported', codes)
        self.assertNotIn('explicit_candidate_mismatch', codes)
        self.assertIn('no_admitted_agent', codes)
        self.assertEqual(plan['launchable'], 0)
        self.assertIsNone(plan['recommended'])
        agent = plan['agents'][0]
        self.assertFalse(agent['admitted'])
        agent_codes = [reason['code'] for reason in agent['reasons']]
        self.assertIn('quota_skip', agent_codes)
        self.assertIn('pool_held', agent_codes)

    def test_explicit_candidate_shape_is_validated(self):
        for bad in ({'candidateId': 'a'},
                    {**self.CANDIDATE_A, 'modelId': None},
                    {**self.CANDIDATE_A, 'modelId': ''},
                    {**self.CANDIDATE_A, 'extra': 'x'},
                    'candidate-a'):
            with self.subTest(bad=bad), self.assertRaises(planner.PlanError):
                planner.build_plan(snapshot(
                    authorization=authorization(explicitCandidate=bad)))


class PlanMultiAgentAutoSelectionTests(unittest.TestCase):
    """Issue #324: auto selection is agent-agnostic — the host's selected
    candidate drives the launch whatever agent or pool it names, with no
    explicitCandidate and no local re-pick."""

    AGENTS = ('devin', 'pi', 'codebuddy')

    def _decision(self, agent, selected='a'):
        rows = [
            {'candidateId': 'a', 'agent': agent, 'profile': 'prof-a',
             'modelId': 'model-a', 'poolId': 'pool',
             'eligible': True, 'skipReasons': [], 'summary': 'first'},
            {'candidateId': 'b', 'agent': 'codex', 'profile': 'default',
             'modelId': 'model-b', 'poolId': 'pool2',
             'eligible': True, 'skipReasons': [], 'summary': 'second'},
        ]
        return quota(selected=selected, rankedCandidates=rows)

    def test_host_selected_agent_is_recommended_without_explicit(self):
        for agent in self.AGENTS:
            with self.subTest(agent=agent):
                plan = planner.build_plan(snapshot(quotaDecision=self._decision(agent)))
                self.assertEqual(plan['status'], 'ready')
                recommended = plan['recommended']
                self.assertEqual(recommended['agent'], agent)
                self.assertEqual(recommended['candidateId'], 'a')
                self.assertEqual(recommended['poolId'], 'pool')
                self.assertEqual(
                    {key: recommended[key] for key in planner.CANDIDATE_FIELDS},
                    {'candidateId': 'a', 'agent': agent, 'profile': 'prof-a',
                     'modelId': 'model-a', 'poolId': 'pool'})
                self.assertNotIn('selection', recommended)

    def test_cross_pool_switch_follows_the_selected_candidate_pool(self):
        # Selected on pool2 while pool's admission is held: only the selected
        # pool's admission gates the launch.
        decision = self._decision('devin', selected='b')
        decision['poolSnapshots']['pool']['admission'] = {
            'status': 'held', 'reason': 'manual_activity', 'detail': 'typing'}
        plan = planner.build_plan(snapshot(quotaDecision=decision))
        self.assertEqual(plan['recommended']['poolId'], 'pool2')
        self.assertEqual(plan['recommended']['agent'], 'codex')

        # And the mirror: the selected pool held yields no admitted agent even
        # though the other pool is clean.
        held = self._decision('devin', selected='b')
        held['poolSnapshots']['pool2']['admission'] = {
            'status': 'held', 'reason': 'manual_activity', 'detail': 'typing'}
        blocked = planner.build_plan(snapshot(quotaDecision=held))
        self.assertEqual(blocked['launchable'], 0)
        self.assertIsNone(blocked['recommended'])
        self.assertIn('no_admitted_agent',
                      [reason['code'] for reason in blocked['reasons']])


class PlanReplayTests(unittest.TestCase):
    def test_replay_is_deterministic(self):
        first = planner.build_plan(snapshot(issues=[issue(3), issue(1), issue(2)]))
        second = planner.build_plan(snapshot(issues=[issue(3), issue(1), issue(2)]))
        self.assertEqual(first, second)
        self.assertEqual(first['planDigest'], second['planDigest'])

    def test_default_path_omits_explicit_keys_from_normalization(self):
        # AE-15 must not perturb the pre-AE-15 normalized shape: absent keys keep
        # inputDigest/planDigest identical to the baseline on the default path.
        normalized = planner.normalize_snapshot(snapshot())
        self.assertNotIn('explicitCandidate', normalized['authorization'])
        self.assertNotIn('autoEvolveCandidate', normalized['quotaDecision'])
        explicit = planner.normalize_snapshot(snapshot(
            authorization=authorization(
                explicitCandidate=dict(PlanExplicitCandidateTests.CANDIDATE_A))))
        self.assertEqual(explicit['authorization']['explicitCandidate'],
                         PlanExplicitCandidateTests.CANDIDATE_A)

    def test_build_plan_writes_nothing(self):
        with tempfile.TemporaryDirectory() as folder:
            previous = os.getcwd()
            os.chdir(folder)
            try:
                planner.build_plan(snapshot())
                self.assertEqual(list(Path(folder).iterdir()), [])
            finally:
                os.chdir(previous)

    def test_snapshot_cli_replays_inner_or_emit_snapshot_document(self):
        for document in (snapshot(issues=[issue(2), issue(1)]),
                         {'snapshot': snapshot(issues=[issue(2), issue(1)]),
                          'plan': {'ignored': True}}):
            with self.subTest(document=list(document)), tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / 'snapshot.json'
                path.write_text(json.dumps(document))
                out = io.StringIO()
                with redirect_stdout(out):
                    self.assertEqual(planner.main(['--snapshot', str(path)]), 0)
                plan = json.loads(out.getvalue())
                self.assertEqual(plan['recommended']['issue'], 1)
                self.assertIs(plan['writes'], False)
                self.assertEqual(plan['at'], NOW)


class FakeTransport:
    """Read-only transport double: records every call and serves one snapshot."""

    def __init__(self, issues=None, details=None, worktrees=None, quota_decision=None,
                 pr_states=None, pr_items=None, refuse_details=()):
        self.calls = []
        self.issues = [{'type': 'issue', 'number': 1, 'title': 'Issue 1',
                        'url': 'https://github.com/example/project/issues/1',
                        'state': 'open', 'labels': ['agent-ready'], 'assignees': []}] \
            if issues is None else issues
        self.details = details or {}
        self.worktrees = worktrees or {'worktrees': [], 'truncated': False,
                                      'hostScope': {'hostIds': ['local'],
                                                    'omittedHostIds': []}}
        self.quota = quota_decision or quota()
        # Optional ``callable(params) -> decision`` for tests that need the
        # recommend answer to vary with the request (e.g. taskTier, #260).
        self.quota_router = None
        self.pr_states = pr_states or {}
        self.pr_items = pr_items or []
        self.refuse_details = set(refuse_details)

    def __call__(self, metadata, runtime_id, method, params, timeout):
        self.calls.append((method, params))
        if method == 'status.get':
            return {'ok': True, 'result': {'runtimeId': runtime_id}}
        if method == 'github.listWorkItems':
            return {'ok': True, 'result': {'items': self.issues + self.pr_items,
                                           'errors': {}}}
        if method == 'github.workItemDetails':
            if params['number'] in self.refuse_details:
                return {'ok': False, 'error': {'code': 'not_found'}}
            return {'ok': True, 'result': self.details.get(params['number'], {
                'body': 'Acceptance:\n- done', 'assignees': [], 'timelineItems': []})}
        if method == 'worktree.list':
            return {'ok': True, 'result': self.worktrees}
        if method == 'github.workItem':
            state = self.pr_states.get(params['number'])
            if state is None:
                return {'ok': False, 'error': {'code': 'not_found'}}
            return {'ok': True, 'result': state}
        if method == 'agent.quota.recommend':
            decision = self.quota_router(params) if self.quota_router else self.quota
            return {'ok': True, 'result': decision}
        if method == 'terminal.startupFollowup':
            return {'ok': True, 'result': {'startupFollowup': None}}
        raise AssertionError('unexpected method %s' % method)

    def methods(self):
        return [method for method, _ in self.calls]


PR_ROW = {'type': 'pr', 'number': 10, 'title': 'PR',
          'url': 'https://github.com/example/project/pull/10', 'state': 'open'}


def cross_reference(number=10, repository='example/project'):
    return {'event': 'cross-referenced',
            'source': {'type': 'pr', 'number': number, 'title': 'PR',
                       'url': 'https://github.com/example/project/pull/%d' % number,
                       'repository': repository}}


class LiveEntryTests(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0, str(SCRIPTS))
        try:
            spec = importlib.util.spec_from_file_location('auto_evolve_plan_entry',
                                                          SCRIPTS / 'plan.py')
            self.entry = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(self.entry)
        finally:
            sys.path.remove(str(SCRIPTS))
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)

    def live_args(self, **overrides):
        auth = self.root / 'auth.json'
        auth.write_text(json.dumps(authorization()))
        args = SimpleNamespace(
            metadata='/private/runtime.json', runtime_id='runtime-test',
            authorization_file=str(auth), timeout=1, limit=20, page=1,
            details_limit=10, worktree_limit=200, pr_limit=20)
        for key, value in overrides.items():
            setattr(args, key, value)
        return args

    def test_live_preview_uses_only_read_methods_and_writes_nothing(self):
        transport = FakeTransport()
        plan = self.entry.preview(self.live_args(), transport,
                                  clock=lambda: 1_700_000_001.0)
        self.assertEqual(plan['recommended']['issue'], 1)
        self.assertEqual(plan['recommended']['agent'], 'pi')
        self.assertIs(plan['writes'], False)
        self.assertEqual(set(transport.methods()), {
            'status.get', 'github.listWorkItems', 'github.workItemDetails',
            'worktree.list', 'agent.quota.recommend'})
        self.assertTrue(all(method in self.entry.READ_METHODS
                            for method in transport.methods()))
        self.assertEqual([path.name for path in self.root.iterdir()], ['auth.json'])

    def test_worktree_list_reads_active_worktrees_only(self):
        # #410: archived rows are filtered before the host's page cap, so the
        # plan asks for unarchived worktrees at the server-default limit.
        transport = FakeTransport()
        self.entry.preview(self.live_args(), transport,
                           clock=lambda: 1_700_000_001.0)
        listings = [params for method, params in transport.calls
                    if method == 'worktree.list']
        self.assertEqual(listings, [{'repo': 'id:repo-test', 'limit': 200,
                                     'includeArchived': False}])

    def test_expired_authorization_rejected_before_any_rpc(self):
        transport = FakeTransport()
        args = self.live_args()
        Path(args.authorization_file).write_text(json.dumps(authorization(expiresAt=NOW)))
        with self.assertRaisesRegex(self.entry.RpcError, 'authorization_expired'):
            self.entry.collect_snapshot(args, transport, clock=lambda: 1_700_000_000.0)
        self.assertEqual(transport.calls, [])

    def test_body_dependency_is_not_queried_outside_authorization(self):
        transport = FakeTransport(details={1: {
            'body': '实施范围与验收标准\n- 完成\n\n依赖 #99',
            'assignees': [], 'timelineItems': []}})
        snapshot = self.entry.collect_snapshot(self.live_args(), transport,
                                               clock=lambda: 1_700_000_001.0)
        self.assertNotIn('github.workItem', transport.methods())
        plan = planner.build_plan(snapshot)
        self.assertEqual(item(plan, 1)['state'], 'waiting')
        self.assertIn('dependency_unverified',
                      [reason['code'] for reason in item(plan, 1)['reasons']])

    def test_timeline_pr_keeps_explicit_link_and_checks_same_repo(self):
        for repository, expected_excluded in (('example/project', True),
                                              ('other/project', False)):
            with self.subTest(repository=repository):
                transport = FakeTransport(
                    details={1: {'body': 'Acceptance:\n- done', 'assignees': [],
                                 'timelineItems': [cross_reference(repository=repository)]}},
                    pr_states={10: {'number': 10, 'state': 'open', 'title': 'PR',
                                    'url': 'https://github.com/example/project/pull/10'}})
                snapshot = self.entry.collect_snapshot(self.live_args(), transport,
                                                       clock=lambda: 1_700_000_001.0)
                plan = planner.build_plan(snapshot)
                if expected_excluded:
                    self.assertEqual(snapshot['pullRequests'][0]['linkedIssues'], [1])
                    self.assertIn('existing_pull_request',
                                  [reason['code'] for reason in item(plan, 1)['reasons']])
                else:
                    self.assertEqual(snapshot['pullRequests'], [])
                    self.assertEqual(item(plan, 1)['state'], 'eligible')

    def test_live_plan_time_is_taken_after_the_quota_decision(self):
        times = iter([1_700_000_000.0, 1_700_000_001.0])
        snapshot = self.entry.collect_snapshot(self.live_args(), FakeTransport(),
                                               clock=lambda: next(times))
        self.assertEqual(snapshot['at'], NOW + 1000)
        plan = planner.build_plan(snapshot)
        self.assertNotIn('snapshot_from_future',
                         [reason['code'] for reason in plan['reasons']])
        self.assertEqual(plan['status'], 'ready')

    def test_same_pull_request_from_two_issues_merges_linked_issues(self):
        transport = FakeTransport(
            issues=[{'type': 'issue', 'number': number, 'title': 'Issue %d' % number,
                     'url': 'https://github.com/example/project/issues/%d' % number,
                     'state': 'open', 'labels': ['agent-ready'], 'assignees': []}
                    for number in (1, 2)],
            details={1: {'body': 'Acceptance:\n- done', 'assignees': [],
                         'timelineItems': [cross_reference()]},
                     2: {'body': 'Acceptance:\n- done', 'assignees': [],
                         'timelineItems': [cross_reference()]}},
            pr_states={10: {'number': 10, 'state': 'open', 'title': 'PR',
                            'url': 'https://github.com/example/project/pull/10'}})
        snapshot = self.entry.collect_snapshot(self.live_args(), transport,
                                               clock=lambda: 1_700_000_001.0)
        self.assertEqual(snapshot['pullRequests'][0]['linkedIssues'], [1, 2])
        plan = planner.build_plan(snapshot)
        for number in (1, 2):
            self.assertIn('existing_pull_request',
                          [reason['code'] for reason in item(plan, number)['reasons']])

    def test_issue_record_freezes_comment_fields(self):
        transport = FakeTransport(details={1: {
            'body': 'Acceptance:\n- done', 'assignees': [], 'timelineItems': [],
            'comments': [{'id': 5, 'author': 'alice', 'body': 'hi',
                          'createdAt': '2026-12-01T00:00:00Z',
                          'url': 'https://github.com/example/project/issues/1#issuecomment-5',
                          'reactions': [{'content': '+1'}], 'isBot': False},
                         'not-a-dict']}})
        snapshot = self.entry.collect_snapshot(self.live_args(), transport,
                                               clock=lambda: 1_700_000_001.0)
        self.assertEqual(snapshot['issues'][0]['comments'], [
            {'author': 'alice', 'body': 'hi', 'createdAt': '2026-12-01T00:00:00Z',
             'url': 'https://github.com/example/project/issues/1#issuecomment-5'}])
        # The extra frozen field must not perturb the normalized plan input.
        self.assertEqual(planner.build_plan(snapshot)['inputDigest'],
                         planner.build_plan(
                             {**snapshot, 'issues': [
                                 {k: v for k, v in snapshot['issues'][0].items()
                                  if k != 'comments'}]})['inputDigest'])

    def test_issues_past_the_detail_cap_enter_the_queue_as_unread(self):
        transport = FakeTransport(
            issues=[{'type': 'issue', 'number': number, 'title': 'Issue %d' % number,
                     'url': 'https://github.com/example/project/issues/%d' % number,
                     'state': 'open', 'labels': ['agent-ready'], 'assignees': []}
                    for number in (1, 2)])
        snapshot = self.entry.collect_snapshot(self.live_args(details_limit=1), transport,
                                               clock=lambda: 1_700_000_001.0)
        self.assertEqual([row['number'] for row in snapshot['issues']], [1, 2])
        plan = planner.build_plan(snapshot)
        self.assertEqual(plan['counts']['authorized'], 2)
        self.assertEqual(item(plan, 2)['state'], 'waiting')
        self.assertIn('detail_unavailable',
                      [reason['code'] for reason in item(plan, 2)['reasons']])
        self.assertTrue(plan['scope']['issues']['detailsTruncated'])

    def test_refused_detail_waits_without_blocking_the_plan(self):
        transport = FakeTransport(
            issues=[{'type': 'issue', 'number': number, 'title': 'Issue %d' % number,
                     'url': 'https://github.com/example/project/issues/%d' % number,
                     'state': 'open', 'labels': ['agent-ready'], 'assignees': []}
                    for number in (1, 2)],
            refuse_details={1})
        snapshot = self.entry.collect_snapshot(self.live_args(), transport,
                                               clock=lambda: 1_700_000_001.0)
        plan = planner.build_plan(snapshot)
        self.assertEqual(plan['status'], 'ready')
        self.assertEqual(item(plan, 1)['state'], 'waiting')
        self.assertIn('detail_unavailable',
                      [reason['code'] for reason in item(plan, 1)['reasons']])
        self.assertEqual(plan['recommended']['issue'], 2)

    def test_pr_state_reads_are_capped_and_unread_prs_still_exclude(self):
        transport = FakeTransport(
            details={1: {'body': 'Acceptance:\n- done', 'assignees': [],
                         'timelineItems': [cross_reference(number) for number in (10, 11)]}},
            pr_states={10: {'number': 10, 'state': 'open', 'title': 'PR',
                            'url': 'https://github.com/example/project/pull/10'}})
        snapshot = self.entry.collect_snapshot(self.live_args(pr_limit=1), transport,
                                               clock=lambda: 1_700_000_001.0)
        self.assertEqual(transport.methods().count('github.workItem'), 1)
        self.assertEqual([row['state'] for row in snapshot['pullRequests']],
                         ['open', 'unknown'])
        plan = planner.build_plan(snapshot)
        self.assertEqual(item(plan, 1)['state'], 'excluded')
        self.assertIn('existing_pull_request',
                      [reason['code'] for reason in item(plan, 1)['reasons']])

    def test_plan_cli_replays_emit_snapshot_wrapper_and_applies_at(self):
        path = self.root / 'snapshot.json'
        path.write_text(json.dumps({'snapshot': snapshot(issues=[issue(1)]),
                                    'plan': {'ignored': True}}))
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(self.entry.main([
                '--snapshot', str(path), '--at', str(NOW + 5000)]), 0)
        plan = json.loads(out.getvalue())
        self.assertEqual(plan['at'], NOW + 5000)
        self.assertEqual(plan['recommended']['issue'], 1)

    def goals_doc(self, version=7, goals=None):
        import auto_evolve_goals as goals_module
        return goals_module.normalize_document({
            'version': version, 'at': NOW, 'updatedBy': 'test',
            'goals': goals if goals is not None else [
                {'id': 'g-speed', 'title': 'Speed', 'priority': 'P0', 'match': {}},
            ],
        })

    def issue_items(self, *numbers, overrides=None):
        overrides = overrides or {}
        return [dict(issue(number, **overrides.get(number, {})), type='issue')
                for number in numbers]

    def test_goals_judge_unconfigured_makes_zero_model_calls(self):
        transport = FakeTransport(issues=self.issue_items(
            1, 2, overrides={2: {'labels': ['agent-ready', 'priority']}}))
        goals = self.goals_doc(goals=[
            {'id': 'g-priority', 'title': 'Priority', 'priority': 'P0',
             'match': {'labels': ['priority']}}])
        snapshot = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_001.0,
            goals=goals, state_dir=self.root)
        self.assertNotIn('goalJudge', snapshot)
        self.assertTrue(all('goalJudgement' not in row for row in snapshot['issues']))
        self.assertEqual([path.name for path in self.root.iterdir()], ['auth.json'])
        plan = planner.build_plan(snapshot, goals=goals)
        # Label matching still works and the rule baseline still decides launch.
        self.assertEqual([row['issue'] for row in plan['goals']['ranking']], [2, 1])
        self.assertEqual(plan['recommended']['issue'], 1)
        self.assertEqual(plan['recommended']['goal'],
                         {'version': 7, 'matched': False,
                          'authoritative': False, 'rankingSource': 'baseline'})

    def test_configured_judge_annotates_snapshot_and_skips_excluded_waiting(self):
        transport = FakeTransport(
            issues=self.issue_items(
                1, 2, 3, 4,
                overrides={2: {'labels': ['agent-ready', 'backend']},
                           3: {'labels': ['agent-ready', 'blocked']},
                           4: {'assignees': ['alice']}}),
            details={4: {'body': 'Acceptance:\n- done', 'assignees': ['alice'],
                         'timelineItems': []}})
        goals = self.goals_doc()
        calls = []

        def judge(payload):
            if 'candidates' in payload:
                # AE-G2 rank call: reverse the baseline order so the agent
                # ranking visibly differs from the rule baseline.
                return {'order': [{'issue': row['issue'],
                                   'reason': 'ranked %d' % row['issue']}
                                  for row in reversed(payload['candidates'])]}
            calls.append(payload)
            number = payload['issue']['number']
            if number == 2:
                return {'goalId': 'g-speed', 'reason': 'materially speeds ticks'}
            return {'goalId': None, 'reason': 'no material goal'}

        snapshot = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_001.0,
            goals=goals, state_dir=self.root, judge_config=judge)
        self.assertEqual([payload['issue']['number'] for payload in calls], [1, 2])
        self.assertEqual(calls[0]['goalsVersion'], 7)
        self.assertEqual(snapshot['issues'][0]['goalJudgement'], {
            'goalId': None, 'reason': 'no material goal',
            'taskTier': None, 'tierReason': None,
            'judgedAt': NOW + 1000, 'goalsVersion': 7})
        self.assertEqual(snapshot['issues'][1]['goalJudgement']['goalId'], 'g-speed')
        for row in snapshot['issues'][2:]:
            self.assertNotIn('goalJudgement', row)
            self.assertNotIn('goalJudgeError', row)
        summary = snapshot['goalJudge']
        self.assertEqual((summary['eligible'], summary['calls'], summary['judged'],
                          summary['failed']), (2, 2, 2, 0))
        # AE-G2: the rank call annotated the snapshot; the comparison shows
        # the agent order while the rule baseline still picks the launch.
        self.assertEqual(snapshot['goalRanking'], [
            {'issue': 2, 'reason': 'ranked 2'},
            {'issue': 1, 'reason': 'ranked 1'}])
        self.assertEqual(snapshot['goalRank']['source'], 'agent')
        plan = planner.build_plan(snapshot, goals=goals)
        self.assertEqual(plan['goals']['rankingSource'], 'agent')
        self.assertEqual([row['issue'] for row in plan['goals']['ranking'][:2]], [2, 1])
        self.assertEqual(plan['goals']['ranking'][0]['rankReason'], 'ranked 2')
        self.assertEqual(plan['goals']['ranking'][0]['primaryGoal']['id'], 'g-speed')
        self.assertEqual(plan['goals']['ranking'][0]['matchedGoals'][0]['via'],
                         ['agent:materially speeds ticks'])
        # G1 annotates only: the rule baseline still picks issue 1.
        self.assertEqual(plan['recommended']['issue'], 1)
        self.assertTrue((self.root / 'goal-judgements.json').is_file())

        # A second collect with unchanged content/version/repo reuses the cache
        # and makes zero judge calls.
        def must_not_run(payload):
            raise AssertionError('cache miss on unchanged issue/goals/repo')

        cached = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_050.0,
            goals=goals, state_dir=self.root, judge_config=must_not_run)
        self.assertEqual(cached['issues'][1]['goalJudgement']['goalId'], 'g-speed')
        self.assertEqual(cached['issues'][1]['goalJudgement']['judgedAt'], NOW + 1000)
        self.assertEqual(cached['goalJudge']['cached'], 2)
        self.assertEqual(cached['goalJudge']['calls'], 0)

        # A goals version upgrade invalidates both entries.
        calls.clear()
        upgraded = self.goals_doc(version=8)
        refreshed = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_051.0,
            goals=upgraded, state_dir=self.root, judge_config=judge)
        self.assertEqual(len(calls), 2)
        self.assertEqual(refreshed['issues'][1]['goalJudgement']['goalsVersion'], 8)

    def test_judge_eligibility_uses_resolved_authorization(self):
        # The tick resolves authorization through scheduler.authorization_policy,
        # which can exclude issues held by active attempts; the judge must see
        # the same exclusion or it spends calls on issues the plan rejects.
        transport = FakeTransport(issues=self.issue_items(1, 2))
        goals = self.goals_doc()
        calls = []

        def judge(payload):
            calls.append(payload['issue']['number'])
            return {'goalId': 'g-speed', 'reason': 'serves speed'}

        def resolver(authorization):
            return {**authorization, 'excludeIssues': [1]}

        snapshot = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_001.0,
            goals=goals, state_dir=self.root, judge_config=judge,
            policy_resolver=resolver)
        self.assertEqual(calls, [2])
        self.assertNotIn('goalJudgement', snapshot['issues'][0])
        self.assertEqual(snapshot['issues'][1]['goalJudgement']['goalId'], 'g-speed')
        self.assertEqual(snapshot['goalJudge']['eligible'], 1)

    def test_cache_isolated_by_repo_and_failures_are_not_cached(self):
        transport = FakeTransport(issues=self.issue_items(1))
        goals = self.goals_doc()
        results = [
            {'goalId': None, 'reason': 'UNKNOWN: timeout'},
            {'goalId': None, 'reason': 'no material goal'},
        ]
        calls = []

        def judge(payload):
            calls.append(payload['issue']['number'])
            return results[min(len(calls) - 1, len(results) - 1)]

        failed = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_001.0,
            goals=goals, state_dir=self.root, judge_config=judge)
        self.assertNotIn('goalJudgement', failed['issues'][0])
        self.assertIn('timeout', failed['issues'][0]['goalJudgeError'])
        self.assertEqual(failed['goalJudge']['failed'], 1)
        self.assertFalse((self.root / 'goal-judgements.json').exists())

        # Retry after a failure calls the judge again and caches the valid null.
        null_cached = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_002.0,
            goals=goals, state_dir=self.root, judge_config=judge)
        self.assertEqual(calls, [1, 1])
        self.assertEqual(null_cached['issues'][0]['goalJudgement']['goalId'], None)
        self.assertTrue((self.root / 'goal-judgements.json').is_file())
        reused = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_003.0,
            goals=goals, state_dir=self.root,
            judge_config=lambda payload: (_ for _ in ()).throw(
                AssertionError('valid null cache entry must be reused')))
        self.assertEqual(reused['issues'][0]['goalJudgement']['reason'],
                         'no material goal')

        # Same content+version but another repo must not reuse the entry.
        other = self.goals_doc()
        other_args = self.live_args()
        Path(other_args.authorization_file).write_text(
            json.dumps(authorization(repo='id:repo-other')))
        repo_calls = []
        self.entry.collect_snapshot(
            other_args, transport, clock=lambda: 1_700_000_004.0,
            goals=other, state_dir=self.root,
            judge_config=lambda payload: repo_calls.append(
                payload['issue']['number']) or {'goalId': None,
                                                'reason': 'other repo'})
        self.assertEqual(repo_calls, [1])

    def test_judge_max_issues_and_round_budget_skip_remaining(self):
        transport = FakeTransport(issues=self.issue_items(1, 2, 3))
        goals = self.goals_doc()
        script = (
            'import json,sys; '
            'p=json.load(sys.stdin); '
            'print(json.dumps({"goalId": None, "reason": "checked %s" % '
            'p["issue"]["number"]}))'
        )
        args = self.live_args(
            judge_command=[sys.executable, '-c', script],
            judge_max_issues=1, judge_timeout_seconds=5,
            judge_budget_seconds=60)
        capped = self.entry.collect_snapshot(
            args, transport, clock=lambda: 1_700_000_001.0, goals=goals,
            state_dir=self.root)
        self.assertEqual(capped['goalJudge']['calls'], 1)
        self.assertEqual(capped['goalJudge']['skipped'], 2)
        self.assertEqual(capped['issues'][0]['goalJudgement']['reason'], 'checked 1')
        self.assertEqual(capped['issues'][1]['goalJudgeSkipped'], 'max_issues')

        # Budget: checked_at, snapshot at, judge start, then after the first
        # judge call the clock is past the 1s round budget. The rank stage
        # adds its own post-judge clock reads afterwards.
        times = iter([1_700_000_000.0] * 3 + [1_700_000_001.0] * 6)
        budget_args = self.live_args(
            judge_command=[sys.executable, '-c', script],
            judge_max_issues=20, judge_timeout_seconds=5,
            judge_budget_seconds=1)
        budget_root = self.root / 'budget'
        budget_root.mkdir()
        budgeted = self.entry.collect_snapshot(
            budget_args, transport, clock=lambda: next(times), goals=goals,
            state_dir=budget_root)
        self.assertEqual(budgeted['goalJudge']['calls'], 1)
        self.assertTrue(budgeted['goalJudge']['budgetExhausted'])
        self.assertEqual(budgeted['issues'][1]['goalJudgeSkipped'], 'budget_exhausted')

    def _rank_answer(self, payload):
        return {'order': [{'issue': row['issue'], 'reason': 'r'}
                          for row in payload['candidates']]}

    def _issue1_record(self):
        return {'title': 'Issue 1', 'body': 'Acceptance:\n- done',
                'labels': ['agent-ready']}

    def _seed_old_judgement(self, record, *, goal_id='g-speed',
                            reason='cached goal hit', goals_version=7,
                            repo='id:repo-test'):
        """A pre-#528 cache entry: valid goal hit, no taskTier key at all."""
        import auto_evolve_goal_judge as goal_judge
        key = goal_judge.content_key(record)
        goal_judge.save_cache(self.root, {key: {
            'goalId': goal_id, 'reason': reason,
            'goalsVersion': goals_version, 'repo': repo,
            'judgedAt': NOW - 5000}})
        return key

    def test_judge_task_tier_is_cached_and_reaches_dispatch_tier(self):
        import auto_evolve_goal_judge as goal_judge
        transport = FakeTransport(issues=self.issue_items(1))
        goals = self.goals_doc()

        def judge(payload):
            if 'candidates' in payload:
                return self._rank_answer(payload)
            return {'goalId': 'g-speed', 'reason': 'serves speed',
                    'taskTier': 'light', 'tierReason': 'single-file fix'}

        snapshot = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_001.0,
            goals=goals, state_dir=self.root, judge_config=judge)
        judgement = snapshot['issues'][0]['goalJudgement']
        self.assertEqual((judgement['taskTier'], judgement['tierReason']),
                         ('light', 'single-file fix'))
        key = goal_judge.content_key(self._issue1_record())
        entry = goal_judge.load_cache(self.root)[key]
        self.assertEqual((entry['taskTier'], entry['tierReason']),
                         ('light', 'single-file fix'))
        # The judge hint won the dispatch tier; the tiered quota re-read ran.
        self.assertEqual(snapshot['dispatchTier']['tier'], 'light')
        self.assertEqual(snapshot['dispatchTier']['source'], 'judge')
        recommends = [params for method, params in transport.calls
                      if method == 'agent.quota.recommend']
        self.assertEqual(recommends[-1].get('taskTier'), 'light')
        plan = planner.build_plan(snapshot, goals=goals)
        self.assertEqual(plan['taskTier'], {
            'tier': 'light', 'source': 'judge',
            'reason': 'no_tier_label; judge: single-file fix'})

        # A recorded tier means the next round reuses the cache, zero calls.
        def must_not_run(payload):
            raise AssertionError('tiered cache entry must be reused')

        cached = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_050.0,
            goals=goals, state_dir=self.root, judge_config=must_not_run)
        self.assertEqual(cached['issues'][0]['goalJudgement']['taskTier'], 'light')
        self.assertEqual(cached['goalJudge']['cached'], 1)
        self.assertEqual(cached['goalJudge']['calls'], 0)
        self.assertEqual(cached['dispatchTier']['source'], 'judge')

    def test_old_cache_entry_without_tier_gets_one_budgeted_backfill(self):
        import auto_evolve_goal_judge as goal_judge
        transport = FakeTransport(issues=self.issue_items(1))
        goals = self.goals_doc()
        key = self._seed_old_judgement(self._issue1_record())
        calls = []

        def judge(payload):
            calls.append(payload)
            if 'candidates' in payload:
                return self._rank_answer(payload)
            return {'goalId': 'g-speed', 'reason': 'cached goal hit',
                    'taskTier': 'standard', 'tierReason': 'ordinary fix'}

        snapshot = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_001.0,
            goals=goals, state_dir=self.root, judge_config=judge)
        relevance = [payload for payload in calls if 'issue' in payload]
        self.assertEqual(len(relevance), 1)
        self.assertEqual(snapshot['goalJudge']['cached'], 1)
        self.assertEqual(snapshot['goalJudge']['tierBackfill'],
                         {'filled': 1, 'failed': 0, 'skipped': 0})
        judgement = snapshot['issues'][0]['goalJudgement']
        self.assertEqual(judgement['goalId'], 'g-speed')
        self.assertEqual(judgement['taskTier'], 'standard')
        entry = goal_judge.load_cache(self.root)[key]
        self.assertIn('taskTier', entry)
        self.assertEqual(entry['taskTier'], 'standard')
        self.assertEqual(snapshot['dispatchTier']['source'], 'judge')

        # A recorded tier decision — even standard — never re-judges.
        def must_not_run(payload):
            raise AssertionError('recorded tier must not re-judge')

        again = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_050.0,
            goals=goals, state_dir=self.root, judge_config=must_not_run)
        self.assertEqual(again['goalJudge']['calls'], 0)
        self.assertEqual(again['goalJudge']['tierBackfill']['filled'], 0)

    def test_failed_backfill_keeps_cached_goal_judgement(self):
        import auto_evolve_goal_judge as goal_judge
        transport = FakeTransport(issues=self.issue_items(1))
        goals = self.goals_doc()
        key = self._seed_old_judgement(self._issue1_record())

        def judge(payload):
            if 'candidates' in payload:
                return self._rank_answer(payload)
            return {'goalId': None, 'reason': 'UNKNOWN: timeout'}

        snapshot = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_001.0,
            goals=goals, state_dir=self.root, judge_config=judge)
        self.assertEqual(snapshot['goalJudge']['tierBackfill']['failed'], 1)
        row = snapshot['issues'][0]
        # The cached goal answer survives; only the tier fill failed.
        self.assertEqual(row['goalJudgement']['goalId'], 'g-speed')
        self.assertEqual(row['goalJudgement']['reason'], 'cached goal hit')
        self.assertIsNone(row['goalJudgement']['taskTier'])
        self.assertNotIn('goalJudgeError', row)
        self.assertIn('timeout', row['goalTierBackfill'])
        # The old-format entry is untouched, so a later round may retry.
        self.assertNotIn('taskTier', goal_judge.load_cache(self.root)[key])
        self.assertEqual(snapshot['dispatchTier']['source'], 'default')

    def test_backfill_respects_max_issues_budget(self):
        import auto_evolve_goal_judge as goal_judge
        transport = FakeTransport(issues=self.issue_items(1, 2))
        goals = self.goals_doc()
        record2 = {'title': 'Issue 2', 'body': 'Acceptance:\n- done',
                   'labels': ['agent-ready']}
        self._seed_old_judgement(record2)
        script = (
            'import json,sys; '
            'p=json.load(sys.stdin); '
            'print(json.dumps({"order": [{"issue": r["issue"], '
            '"reason": "r"} for r in p["candidates"]]} '
            'if "candidates" in p else '
            '{"goalId": None, "reason": "no material goal", '
            '"taskTier": "light", "tierReason": "small"}))'
        )
        args = self.live_args(
            judge_command=[sys.executable, '-c', script],
            judge_max_issues=1, judge_timeout_seconds=5,
            judge_budget_seconds=60)
        snapshot = self.entry.collect_snapshot(
            args, transport, clock=lambda: 1_700_000_001.0,
            goals=goals, state_dir=self.root)
        self.assertEqual(snapshot['goalJudge']['calls'], 1)
        self.assertEqual(snapshot['goalJudge']['tierBackfill']['skipped'], 1)
        row2 = snapshot['issues'][1]
        self.assertEqual(row2['goalJudgement']['reason'], 'cached goal hit')
        self.assertIsNone(row2['goalJudgement']['taskTier'])
        self.assertEqual(row2['goalTierBackfill'], 'max_issues')
        self.assertNotIn('goalJudgeSkipped', row2)
        # Issue 2's cache entry is still old-format for a later retry.
        key2 = goal_judge.content_key(record2)
        self.assertNotIn('taskTier', goal_judge.load_cache(self.root)[key2])

    def test_slow_judge_refreshes_time_and_stale_quota(self):
        first_quota = quota(decidedAt=NOW - 1000)
        fresh_quota = quota(decisionId='decision-2', decidedAt=NOW + 599_000)
        for pool in fresh_quota['poolSnapshots'].values():
            pool['observedAt'] = NOW + 599_000
        issue_row = dict(issue(1), type='issue')

        class QuotaSequenceTransport(FakeTransport):
            def __init__(self):
                super().__init__(issues=[issue_row])
                self.decisions = [first_quota, fresh_quota]
                self.quota_reads = 0

            def __call__(self, metadata, runtime_id, method, params, timeout):
                if method == 'agent.quota.recommend':
                    self.calls.append((method, params))
                    decision = self.decisions[min(self.quota_reads,
                                                  len(self.decisions) - 1)]
                    self.quota_reads += 1
                    return {'ok': True, 'result': decision}
                return super().__call__(metadata, runtime_id, method, params, timeout)

        transport = QuotaSequenceTransport()
        times = iter([1_700_000_000.0] * 3 + [1_700_000_600.0] * 6)
        snapshot = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: next(times),
            goals=self.goals_doc(), state_dir=self.root,
            judge_config=lambda payload: {'goalId': None, 'reason': 'checked'})
        self.assertEqual(transport.methods().count('agent.quota.recommend'), 2)
        self.assertEqual(snapshot['quotaDecision']['decisionId'], 'decision-2')
        self.assertEqual(snapshot['at'], NOW + 600_000)
        plan = planner.build_plan(snapshot, goals=self.goals_doc())
        self.assertNotIn('snapshot_expired',
                         [reason['code'] for reason in plan['reasons']])
        self.assertEqual(plan['status'], 'ready')

    def rank_aware_judge(self, order=None, calls=None):
        """A judge double answering both relevance and rank payloads."""
        def judge(payload):
            if 'candidates' in payload:
                if calls is not None:
                    calls.append(payload)
                if order is not None:
                    return order(payload)
                return {'order': [{'issue': row['issue'],
                                   'reason': 'baseline %d' % row['baselineRank']}
                                  for row in payload['candidates']]}
            return {'goalId': None, 'reason': 'no material goal'}
        return judge

    def test_rank_judge_partial_order_appends_baseline_tail(self):
        transport = FakeTransport(issues=self.issue_items(1, 2, 3))
        goals = self.goals_doc()
        rank_calls = []

        def judge(payload):
            if 'candidates' in payload:
                rank_calls.append(payload)
                return {'order': [{'issue': 3, 'reason': 'serves the goal'}]}
            return {'goalId': None, 'reason': 'no material goal'}

        snapshot = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_001.0,
            goals=goals, state_dir=self.root, judge_config=judge)
        self.assertEqual(len(rank_calls), 1)
        payload = rank_calls[0]
        self.assertEqual(payload['goalsVersion'], 7)
        self.assertEqual(payload['baselineOrder'], [1, 2, 3])
        rows = {row['issue']: row for row in payload['candidates']}
        self.assertEqual([row['baselineRank'] for row in
                          (rows[1], rows[2], rows[3])], [1, 2, 3])
        self.assertEqual(set(rows[1]), {'issue', 'title', 'url', 'labels',
                                        'priority', 'priorityRank',
                                        'dependencies', 'goalJudgement',
                                        'labelGoalIds', 'baselineRank',
                                        'body'})
        # Missing candidates are appended in baseline order.
        self.assertEqual(snapshot['goalRanking'], [
            {'issue': 3, 'reason': 'serves the goal'},
            {'issue': 1, 'reason': 'baseline_fallback'},
            {'issue': 2, 'reason': 'baseline_fallback'}])
        self.assertEqual(snapshot['goalRank']['source'], 'agent')
        plan = planner.build_plan(snapshot, goals=goals)
        self.assertEqual(plan['goals']['rankingSource'], 'agent')
        self.assertEqual([row['issue'] for row in
                          plan['goals']['ranking'][:3]], [3, 1, 2])
        self.assertEqual(plan['goals']['ranking'][0]['rankReason'],
                         'serves the goal')
        # Observation mode: the rule baseline still decides the launch.
        self.assertEqual(plan['recommended']['issue'], 1)
        self.assertTrue((self.root / 'goal-rankings.json').is_file())

        # An unchanged candidate set + goals version reuses the rank cache.
        def must_not_run(payload):
            raise AssertionError('rank cache miss on unchanged inputs')

        cached = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_050.0,
            goals=goals, state_dir=self.root, judge_config=must_not_run)
        self.assertEqual(cached['goalRanking'], snapshot['goalRanking'])
        self.assertEqual(cached['goalRank']['cached'], 1)
        self.assertEqual(cached['goalRank']['calls'], 0)

    def test_rank_judge_invalid_output_writes_no_annotation(self):
        transport = FakeTransport(issues=self.issue_items(1, 2))
        goals = self.goals_doc()

        def judge(payload):
            if 'candidates' in payload:
                return {'order': [{'issue': 99, 'reason': 'hallucinated'},
                                  {'issue': 1, 'reason': 'dup'},
                                  {'issue': 1, 'reason': 'dup again'}]}
            return {'goalId': None, 'reason': 'no material goal'}

        snapshot = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_001.0,
            goals=goals, state_dir=self.root, judge_config=judge)
        self.assertNotIn('goalRanking', snapshot)
        self.assertEqual(snapshot['goalRank']['status'], 'failed')
        self.assertEqual(snapshot['goalRank']['source'], 'baseline_fallback')
        self.assertFalse((self.root / 'goal-rankings.json').exists())
        plan = planner.build_plan(snapshot, goals=goals)
        self.assertEqual(plan['goals']['rankingSource'], 'baseline_fallback')
        self.assertEqual(plan['recommended']['issue'], 1)

    def test_rank_stage_shares_the_round_budget(self):
        transport = FakeTransport(issues=self.issue_items(1, 2))
        goals = self.goals_doc()
        log = self.root / 'judge-calls.log'
        script = (
            'import json,sys; p=json.loads(sys.stdin.read()); '
            'open(%r, "a").write("rank\\n" if "candidates" in p else "relevance\\n"); '
            'print(json.dumps({"order": [{"issue": r["issue"], "reason": "x"} '
            'for r in p["candidates"]]}) if "candidates" in p else '
            'json.dumps({"goalId": None, "reason": "no material goal"}))' % str(log))
        # checked_at, snapshot at, judge start are all 0; the relevance call
        # finishes past the 1s round budget, so rank has no budget left.
        times = iter([1_700_000_000.0] * 3 + [1_700_000_002.0] * 8)
        snapshot = self.entry.collect_snapshot(
            self.live_args(judge_command=[sys.executable, '-c', script],
                           judge_max_issues=20, judge_timeout_seconds=5,
                           judge_budget_seconds=1),
            transport, clock=lambda: next(times), goals=goals,
            state_dir=self.root)
        self.assertEqual(log.read_text().splitlines(), ['relevance'])
        self.assertNotIn('goalRanking', snapshot)
        self.assertEqual(snapshot['goalRank']['status'], 'skipped')
        self.assertEqual(snapshot['goalRank']['reason'], 'budget_exhausted')
        self.assertEqual(snapshot['goalRank']['source'], 'baseline_fallback')
        self.assertEqual(snapshot['goalRank']['calls'], 0)

    def test_rank_subprocess_invalid_utf8_degrades_to_fallback(self):
        transport = FakeTransport(issues=self.issue_items(1, 2))
        goals = self.goals_doc()
        script = (
            'import json,sys; p=json.loads(sys.stdin.read()); '
            'sys.stdout.buffer.write(bytes([255])) if "candidates" in p '
            'else print(json.dumps({"goalId": None, "reason": "no"}))')
        snapshot = self.entry.collect_snapshot(
            self.live_args(judge_command=[sys.executable, '-c', script]),
            transport, clock=lambda: 1_700_000_001.0, goals=goals,
            state_dir=self.root)
        self.assertNotIn('goalRanking', snapshot)
        self.assertEqual(snapshot['goalRank']['status'], 'failed')
        self.assertEqual(snapshot['goalRank']['source'], 'baseline_fallback')
        self.assertIn('invalid_output', snapshot['goalRank']['reason'])
        plan = planner.build_plan(snapshot, goals=goals)
        self.assertEqual(plan['goals']['rankingSource'], 'baseline_fallback')

    def test_pool_constraint_preserves_authoritative_issue_order_and_explicit_selection(self):
        data = snapshot(issues=[issue(1), issue(2)])
        goals = {**self.goals_doc(), 'authoritative': True}
        data['goalRanking'] = [{'issue': 2, 'reason': 'goal first'},
                               {'issue': 1, 'reason': 'baseline tail'}]
        data['goalRank'] = {'source': 'agent', 'status': 'ok', 'goalsVersion': goals['version']}
        binding = {'clientMutationId': 'in-progress', 'terminalHandle': 'term-1'}
        data['authorization'].update(
            schedulerCapacity={'poolId': 'pool', 'currentActive': 1,
                               'maxActive': 2, 'reason': None},
            parallelConstraint={'poolId': 'pool', 'launches': [binding]})
        routing = data['quotaDecision']
        routing['poolSnapshots']['pool'].update(
            activeInFlight=1, maxConcurrency=2, autoEvolveInFlight=[binding])
        planned = planner.build_plan(data, goals=goals)
        self.assertEqual((planned['recommended']['issue'], planned['launchable']), (2, 1))
        # An explicit cross-pool candidate stays explicit even when the host's
        # constrained recommendation can only choose the in-pool candidate.
        selection = {key: routing['rankedCandidates'][1][key] for key in planner.CANDIDATE_FIELDS}
        data['authorization']['explicitCandidate'] = selection
        routing['autoEvolveCandidate'] = selection
        refused = planner.build_plan(data, goals=goals)
        self.assertIsNone(refused['recommended'])
        self.assertIn('explicit_candidate_mismatch', [r['code'] for r in refused['reasons']])

    def test_rank_judge_skipped_without_goals_and_replay_keeps_agent_order(self):
        transport = FakeTransport(issues=self.issue_items(1, 2))
        goals = self.goals_doc()
        rank_calls = []
        judge = self.rank_aware_judge(calls=rank_calls)
        snapshot = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_001.0,
            goals=goals, state_dir=self.root, judge_config=judge)
        # Reverse the stored annotation: replay must reproduce the agent
        # order, not the baseline, through normalize + inputDigest.
        snapshot['goalRanking'] = list(reversed(snapshot['goalRanking']))
        plan = planner.build_plan(snapshot, goals=goals)
        self.assertEqual(plan['goals']['rankingSource'], 'agent')
        self.assertEqual(plan['goals']['ranking'][0]['issue'],
                         snapshot['goalRanking'][0]['issue'])

        # No goals document: the rank stage records a skip, never a call.
        rank_calls.clear()
        bare = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_002.0,
            goals=None, state_dir=self.root, judge_config=judge)
        self.assertEqual(rank_calls, [])
        self.assertEqual(bare['goalRank']['status'], 'skipped')
        self.assertEqual(bare['goalRank']['reason'], 'goals_unconfigured')
        self.assertIsNone(bare['goalRank']['source'])
        self.assertNotIn('goalRanking', bare)

    def test_dependency_states_merge_precedence_and_rpc_boundary(self):
        import auto_evolve_scheduler as scheduler

        repo = authorization()['repo']
        # Scheduler cache records #439 (closed), #438 (closed), #437 (closed), #436 (closed).
        scheduler.record_dependency_states(self.root, repo, [
            {'issue': 439, 'state': 'closed', 'source': 'scheduler_reconcile', 'observedAt': NOW},
            {'issue': 438, 'state': 'closed', 'source': 'scheduler_reconcile', 'observedAt': NOW},
            {'issue': 437, 'state': 'closed', 'source': 'scheduler_reconcile', 'observedAt': NOW},
            {'issue': 436, 'state': 'closed', 'source': 'scheduler_reconcile', 'observedAt': NOW},
        ])
        # Authorization explicitly overrides #438 -> open and #437 -> unknown,
        # omits #439 (filled by cache) and omits #999 (absent everywhere -> unverified).
        args = self.live_args(state_dir=str(self.root))
        Path(args.authorization_file).write_text(json.dumps(authorization(
            dependencyStates={'438': 'open', '437': 'unknown'})))

        transport = FakeTransport(
            issues=[
                {'type': 'issue', 'number': n, 'title': f'Issue {n}',
                 'url': f'https://github.com/example/project/issues/{n}',
                 'state': 'open', 'labels': ['agent-ready'], 'assignees': []}
                for n in (436, 440, 441, 442, 443, 444)
            ],
            details={
                436: {'body': 'Acceptance:\n- reopened', 'assignees': [], 'timelineItems': []},
                440: {'body': 'Depends on: #439\n\nAcceptance:\n- done', 'assignees': [], 'timelineItems': []},
                441: {'body': 'Depends on: #438\n\nAcceptance:\n- done', 'assignees': [], 'timelineItems': []},
                442: {'body': 'Depends on: #437\n\nAcceptance:\n- done', 'assignees': [], 'timelineItems': []},
                443: {'body': 'Depends on: #999\n\nAcceptance:\n- done', 'assignees': [], 'timelineItems': []},
                444: {'body': 'Depends on: #436\n\nAcceptance:\n- done', 'assignees': [], 'timelineItems': []},
            },
        )
        snap = self.entry.collect_snapshot(args, transport, clock=lambda: 1_700_000_001.0,
                                           state_dir=self.root)
        # Body dependency declarations must never expand github.workItem / listWorkItems RPCs.
        self.assertNotIn('github.workItem', transport.methods())
        self.assertEqual(transport.methods().count('github.listWorkItems'), 1)

        plan = planner.build_plan(snap)
        # #440: absent in auth, closed in scheduler cache -> eligible (no longer waiting).
        self.assertEqual(item(plan, 440)['state'], 'eligible')
        # #441: auth 'open' overrides cache 'closed' -> dependency_open.
        self.assertEqual(item(plan, 441)['state'], 'waiting')
        self.assertIn('dependency_open', [r['code'] for r in item(plan, 441)['reasons']])
        # #442: auth 'unknown' overrides cache 'closed' -> dependency_unverified.
        self.assertEqual(item(plan, 442)['state'], 'waiting')
        self.assertIn('dependency_unverified', [r['code'] for r in item(plan, 442)['reasons']])
        # #443: absent in auth and absent in cache -> dependency_unverified.
        self.assertEqual(item(plan, 443)['state'], 'waiting')
        self.assertIn('dependency_unverified', [r['code'] for r in item(plan, 443)['reasons']])
        # #444: #436 is live 'open' in listWorkItems, overriding stale cached 'closed'.
        self.assertEqual(item(plan, 444)['state'], 'waiting')
        self.assertIn('dependency_open', [r['code'] for r in item(plan, 444)['reasons']])

    def test_dependency_states_cold_start_backfill_from_ledger(self):
        # #473: no dependency-states.json yet, but the local ledger holds an
        # Accepted attempt with proven merge evidence for #439. The plan
        # read seeds the cache from it without any extra GitHub RPC.
        delivered_attempt(self.root, issue=439, attempt='a-439', at=NOW)
        self.assertFalse((self.root / 'dependency-states.json').exists())
        transport = FakeTransport(
            issues=[
                {'type': 'issue', 'number': 440, 'title': 'Issue 440',
                 'url': 'https://github.com/example/project/issues/440',
                 'state': 'open', 'labels': ['agent-ready'], 'assignees': []},
            ],
            details={
                440: {'body': 'Depends on: #439\n\nAcceptance:\n- done',
                      'assignees': [], 'timelineItems': []},
            },
        )
        args = self.live_args(state_dir=str(self.root))
        snap = self.entry.collect_snapshot(args, transport,
                                           clock=lambda: 1_700_000_001.0,
                                           state_dir=self.root)
        self.assertEqual(snap['dependencyStates'], {'439': 'merged'})
        document = json.loads((self.root / 'dependency-states.json').read_text())
        self.assertEqual(document['repos']['id:repo-test']['439']['source'],
                         'ledger_merge')
        details_numbers = [params.get('number') for method, params in transport.calls
                           if method == 'github.workItemDetails']
        self.assertNotIn(439, details_numbers)
        self.assertEqual(transport.methods().count('github.listWorkItems'), 1)

        plan = planner.build_plan(snap)
        self.assertEqual(item(plan, 440)['state'], 'eligible')
        # A second collect does not rescan: evidence added after the marker
        # stays out of the cache.
        delivered_attempt(self.root, issue=438, attempt='a-438', at=NOW)
        snap2 = self.entry.collect_snapshot(args, transport,
                                            clock=lambda: 1_700_000_002.0,
                                            state_dir=self.root)
        self.assertNotIn('438', snap2['dependencyStates'])

    def test_dependency_states_preview_backfill_writes_nothing(self):
        # The read-only preview path merges the same local evidence in
        # memory: the answer includes the seeded state, no file is written.
        delivered_attempt(self.root, issue=439, attempt='a-439', at=NOW)
        transport = FakeTransport(
            issues=[issue(440, type='issue',
                          body='Depends on: #439\n\nAcceptance:\n- done')],
            details={440: {'body': 'Depends on: #439\n\nAcceptance:\n- done',
                           'assignees': [], 'timelineItems': []}},
        )
        args = self.live_args(state_dir=str(self.root))
        snap = self.entry.collect_snapshot(args, transport,
                                           clock=lambda: 1_700_000_001.0,
                                           state_dir=self.root, write_cache=False)
        self.assertEqual(snap['dependencyStates'], {'439': 'merged'})
        self.assertFalse((self.root / 'dependency-states.json').exists())
        plan = planner.build_plan(snap)
        self.assertEqual(item(plan, 440)['state'], 'eligible')

    def test_live_refusal_is_json_and_creates_nothing(self):
        err = io.StringIO()
        with redirect_stderr(err):
            self.assertEqual(self.entry.main([
                '--metadata', '/private/runtime.json', '--runtime-id', 'runtime-test',
                '--authorization-file', str(self.root / 'missing.json')]), 1)
        self.assertIn('ok', json.loads(err.getvalue()))
        self.assertEqual(sorted(path.name for path in self.root.iterdir()), [])


if __name__ == '__main__':
    unittest.main()
