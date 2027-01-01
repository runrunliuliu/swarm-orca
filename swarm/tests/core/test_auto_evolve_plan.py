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

    def test_parse_dependencies_comma_separated_and_boundaries(self):
        cases = [
            ('Depends on: #701, #703, #718', [701, 703, 718]),
            ('Depends on: #701 ,#703 , #718', [701, 703, 718]),
            ('Depends on: #701, #703, #701', [701, 703]),
            ('Depends on: #701', [701]),
            ('Depends on: owner/repo#701, #703', [701, 703]),
            ('依赖：#701，#703、#718', [701, 703, 718]),
            ('Depends on: #701, #703\nBlocked by: #718', [701, 703, 718]),
            ('Depends on: #701, #703. See #718 and Fixes #719.', [701, 703]),
            ('Depends on: #701, Fixes #718', [701]),
            ('Depends on: #701\n#703', [701]),
            ('See #701, #703\nFixes #718', []),
            ('hereafter #701', []),
        ]
        for body, expected in cases:
            with self.subTest(body=body):
                self.assertEqual(planner.parse_dependencies(body), expected)

        # Explicit dependencies field keeps priority over body parsing.
        plan_explicit = planner.build_plan(snapshot(
            issues=[issue(717, body='Depends on: #701, #703, #718\n\nAcceptance:\n- done',
                          dependencies=[999])],
            dependencyStates={'701': 'closed', '703': 'closed', '718': 'closed'}))
        self.assertEqual(item(plan_explicit, 717)['dependencies'], [999])
        self.assertEqual(item(plan_explicit, 717)['reasons'],
                         [{'code': 'dependency_unverified', 'detail': [999]}])

        plan_empty = planner.build_plan(snapshot(
            issues=[issue(717, body='Depends on: #701, #703, #718\n\nAcceptance:\n- done',
                          dependencies=[])]))
        self.assertEqual(item(plan_empty, 717)['dependencies'], [])
        self.assertEqual(item(plan_empty, 717)['state'], 'eligible')

    def test_comma_separated_dependencies_middle_item_blocks_and_releases(self):
        body = 'Depends on: #701, #703, #718\n\nAcceptance:\n- done'
        # First and last closed, middle open -> waiting on dependency_open [703].
        plan_open = planner.build_plan(snapshot(
            issues=[issue(717, body=body)],
            dependencyStates={'701': 'closed', '703': 'open', '718': 'closed'}))
        self.assertEqual(plan_open['launchable'], 0)
        self.assertIsNone(plan_open['recommended'])
        self.assertEqual(item(plan_open, 717)['state'], 'waiting')
        self.assertEqual(item(plan_open, 717)['reasons'],
                         [{'code': 'dependency_open', 'detail': [703]}])

        # First and last closed, middle unverified -> waiting on dependency_unverified [703].
        plan_unverified = planner.build_plan(snapshot(
            issues=[issue(717, body=body)],
            dependencyStates={'701': 'closed', '718': 'closed'}))
        self.assertEqual(plan_unverified['launchable'], 0)
        self.assertIsNone(plan_unverified['recommended'])
        self.assertEqual(item(plan_unverified, 717)['state'], 'waiting')
        self.assertEqual(item(plan_unverified, 717)['reasons'],
                         [{'code': 'dependency_unverified', 'detail': [703]}])

        # All satisfied -> eligible and recommended.
        plan_ready = planner.build_plan(snapshot(
            issues=[issue(717, body=body)],
            dependencyStates={'701': 'closed', '703': 'closed', '718': 'closed'}))
        self.assertEqual(item(plan_ready, 717)['state'], 'eligible')
        self.assertEqual(plan_ready['launchable'], 1)
        self.assertEqual(plan_ready['recommended']['issue'], 717)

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

    def test_in_flight_unattributed_surfaces_host_failure_reason(self):
        # Issue #820: a host that reports autoEvolveInFlightFailure keeps the
        # subreason on the plan reason; an old host without it is unchanged.
        launches = [{'clientMutationId': 'first', 'terminalHandle': 'term-1'}]
        auth = authorization(
            schedulerCapacity={'poolId': 'pool', 'currentActive': 1, 'maxActive': 2},
            parallelConstraint={'poolId': 'pool', 'launches': launches})
        failed = quota()
        failed['poolSnapshots']['pool']['autoEvolveInFlightFailure'] = {
            'reason': 'launch_not_verified', 'detail': 'term-1'}
        plan = planner.build_plan(snapshot(authorization=auth, quotaDecision=failed))
        reason = next(row for row in plan['reasons']
                      if row['code'] == 'in_flight_unattributed')
        self.assertEqual(reason['detail'], 'pool')
        self.assertEqual(reason['autoEvolveInFlightFailure'],
                         {'reason': 'launch_not_verified', 'detail': 'term-1'})

        plain = quota()
        plan = planner.build_plan(snapshot(authorization=auth, quotaDecision=plain))
        reason = next(row for row in plan['reasons']
                      if row['code'] == 'in_flight_unattributed')
        self.assertNotIn('autoEvolveInFlightFailure', reason)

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


class PlanMentoredTests(unittest.TestCase):
    """Issue #525: opt-in mentored launch mode over task_tier routing."""

    POLICY = {'tiers': ['standard', 'heavy'], 'excludeLabels': ['documentation'],
              'workerAgents': ['pi'], 'mentorAgents': ['codex']}

    def mentored(self, **overrides):
        policy = dict(self.POLICY)
        policy.update(overrides)
        return authorization(mentored=policy)

    def test_opt_in_required_for_any_mentored_output(self):
        # Without the policy key the plan is the pre-#525 shape: no launchMode,
        # no taskTier, no worker/mentor — even when issues carry annotations.
        snap = snapshot(issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'})])
        plan = planner.build_plan(snap)
        self.assertNotIn('launchMode', plan['items'][0])
        self.assertNotIn('taskTier', plan['items'][0])
        self.assertNotIn('launchMode', plan['recommended'])
        self.assertNotIn('worker', plan['recommended'])
        normalized = planner.normalize_snapshot(snap)
        self.assertNotIn('mentored', normalized['authorization'])

    def test_trae_worker_hook_skip_survives_single_fallback(self):
        workers = quota(selected=None)
        workers['rankedCandidates'][0].update(agent='trae', eligible=False,
                                              skipReasons=['trae_hook_missing'])
        plan = planner.build_plan(snapshot(
            authorization=self.mentored(workerAgents=['trae']),
            quotaDecision=quota(selected='b'), workerQuotaDecision=workers,
            issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'})]))
        self.assertEqual(plan['recommended']['launchMode'], 'single')
        self.assertEqual(plan['recommended']['agent'], 'codex')
        self.assertEqual(plan['traeHook']['skipped'], {'a': 'trae_hook_missing'})

    def test_matching_tier_pairs_worker_and_mentor(self):
        plan = planner.build_plan(snapshot(
            authorization=self.mentored(),
            issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'})]))
        recommended = plan['recommended']
        self.assertEqual(recommended['launchMode'], 'mentored')
        self.assertEqual(recommended['taskTier'], {'tier': 'heavy', 'source': 'label'})
        self.assertEqual(recommended['worker']['candidateId'], 'a')
        self.assertEqual(recommended['worker']['agent'], 'pi')
        self.assertEqual(recommended['mentor']['candidateId'], 'b')
        self.assertEqual(recommended['mentor']['agent'], 'codex')
        self.assertEqual(recommended['mentor']['poolId'], 'pool2')
        self.assertTrue(recommended['worker']['reason'])
        self.assertTrue(recommended['mentor']['reason'])
        row = item(plan, 1)
        self.assertEqual(row['launchMode'], 'mentored')
        self.assertEqual(row['taskTier']['tier'], 'heavy')
        self.assertEqual(row['launchModeReason'], {'code': 'task_tier'})
        self.assertEqual(row['worker']['candidateId'], 'a')
        self.assertEqual(row['mentor']['candidateId'], 'b')

    def test_item_reports_the_single_path_basis(self):
        plan = planner.build_plan(snapshot(
            authorization=self.mentored(),
            issues=[issue(1, taskTier={'tier': 'light', 'source': 'label'})]))
        row = item(plan, 1)
        self.assertEqual(row['launchMode'], 'single')
        self.assertEqual(row['launchModeReason'], {'code': 'task_tier_not_mentored'})
        excluded = planner.build_plan(snapshot(
            authorization=self.mentored(tiers=['heavy']),
            issues=[issue(1, labels=['agent-ready', 'documentation'],
                          taskTier={'tier': 'heavy', 'source': 'label'})]))
        self.assertEqual(item(excluded, 1)['launchModeReason'],
                         {'code': 'excluded_label'})
        overridden = planner.build_plan(snapshot(
            authorization=self.mentored(),
            issues=[issue(1, taskTier={'tier': 'light', 'source': 'label'},
                          launchModeOverride='single')]))
        self.assertEqual(item(overridden, 1)['launchModeReason'],
                         {'code': 'explicit_override'})

    def test_light_tier_and_excluded_label_stay_single(self):
        for labels, tier in ((['agent-ready'], 'light'),
                             (['agent-ready', 'documentation'], 'heavy')):
            with self.subTest(labels=labels, tier=tier):
                plan = planner.build_plan(snapshot(
                    authorization=self.mentored(),
                    issues=[issue(1, labels=labels,
                                  taskTier={'tier': tier, 'source': 'label'})]))
                self.assertEqual(plan['recommended']['launchMode'], 'single')
                self.assertNotIn('worker', plan['recommended'])
                self.assertNotIn('mentor', plan['recommended'])

    def test_tier_outside_mentored_tiers_stays_single(self):
        plan = planner.build_plan(snapshot(
            authorization=self.mentored(tiers=['heavy']),
            issues=[issue(1, taskTier={'tier': 'standard', 'source': 'reclassify'})]))
        self.assertEqual(plan['recommended']['launchMode'], 'single')
        self.assertEqual(plan['recommended']['taskTier']['source'], 'reclassify')

    def test_explicit_override_wins_in_both_directions(self):
        mentored_on_light = planner.build_plan(snapshot(
            authorization=self.mentored(),
            issues=[issue(1, taskTier={'tier': 'light', 'source': 'label'},
                          launchModeOverride='mentored')]))
        self.assertEqual(mentored_on_light['recommended']['launchMode'], 'mentored')
        single_on_heavy = planner.build_plan(snapshot(
            authorization=self.mentored(),
            issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'},
                          launchModeOverride='single')]))
        self.assertEqual(single_on_heavy['recommended']['launchMode'], 'single')
        self.assertNotIn('worker', single_on_heavy['recommended'])

    def test_mentor_pool_held_falls_back_to_single_with_reason(self):
        held = quota()
        held['poolSnapshots']['pool2']['admission'] = {'status': 'held',
                                                     'reason': 'pool_held'}
        plan = planner.build_plan(snapshot(
            authorization=self.mentored(), quotaDecision=held,
            issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'})]))
        recommended = plan['recommended']
        self.assertEqual(recommended['launchMode'], 'single')
        self.assertEqual(recommended['launchModeReason']['code'],
                         'mentor_unavailable_fallback_single')
        self.assertEqual(recommended['launchModeReason']['detail'], 'mentor')
        self.assertEqual(item(plan, 1)['launchMode'], 'single')
        self.assertEqual(item(plan, 1)['launchModeReason']['code'],
                         'mentor_unavailable_fallback_single')
        self.assertNotIn('worker', recommended)

    def test_worker_role_without_candidate_falls_back(self):
        plan = planner.build_plan(snapshot(
            authorization=self.mentored(workerAgents=['not-an-agent']),
            issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'})]))
        self.assertEqual(plan['recommended']['launchMode'], 'single')
        self.assertEqual(plan['recommended']['launchModeReason']['detail'], 'worker')

    def test_pair_never_shares_one_pool(self):
        shared = quota(rankedCandidates=[
            {'candidateId': 'a', 'agent': 'pi', 'profile': 'default',
             'modelId': 'model', 'poolId': 'pool', 'eligible': True,
             'skipReasons': [], 'summary': 'best'},
            {'candidateId': 'b', 'agent': 'codex', 'profile': 'default',
             'modelId': 'model2', 'poolId': 'pool', 'eligible': True,
             'skipReasons': [], 'summary': 'second'}])
        plan = planner.build_plan(snapshot(
            authorization=self.mentored(), quotaDecision=shared,
            issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'})]))
        self.assertEqual(plan['recommended']['launchMode'], 'single')
        self.assertEqual(plan['recommended']['launchModeReason']['code'],
                         'mentor_unavailable_fallback_single')

    def test_pair_backtracks_past_a_worker_that_strands_the_mentor(self):
        # Rank order puts the mentor-role candidate first. A greedy pairing
        # would take it as worker and find no legal mentor; the planner must
        # try the next admitted worker candidate instead.
        pool_snapshot = {'poolId': 'p', 'observedAt': NOW - 1000,
                         'source': 'live_quota', 'isStale': False,
                         'activeInFlight': 0, 'admission': {'status': 'admitted'},
                         'primaryWindow': None, 'secondaryWindow': None}
        rows = [
            {'candidateId': 'm', 'agent': 'claude', 'profile': 'default',
             'modelId': 'strong', 'poolId': 'pm', 'eligible': True,
             'skipReasons': [], 'summary': 'mentor-only'},
            {'candidateId': 'w', 'agent': 'codex', 'profile': 'default',
             'modelId': 'light', 'poolId': 'pw', 'eligible': True,
             'skipReasons': [], 'summary': 'worker'},
        ]
        decision = quota(selected='m', rankedCandidates=rows,
                         poolSnapshots={'pm': dict(pool_snapshot, poolId='pm'),
                                        'pw': dict(pool_snapshot, poolId='pw')})
        plan = planner.build_plan(snapshot(
            authorization=self.mentored(workerAgents=None,
                                        mentorAgents=['claude'],
                                        tiers=['heavy']),
            quotaDecision=decision,
            issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'})]))
        recommended = plan['recommended']
        self.assertEqual(recommended['launchMode'], 'mentored')
        self.assertEqual(recommended['worker']['candidateId'], 'w')
        self.assertEqual(recommended['mentor']['candidateId'], 'm')
        self.assertEqual(recommended['mentor']['agent'], 'claude')

    def test_worker_role_selects_the_launch_candidate(self):
        # The host selected 'a', but the worker role names 'codex': the
        # recommendation launches through 'b' and mentors with 'a'.
        plan = planner.build_plan(snapshot(
            authorization=self.mentored(workerAgents=['codex'],
                                        mentorAgents=['pi']),
            issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'})]))
        recommended = plan['recommended']
        self.assertEqual(recommended['launchMode'], 'mentored')
        self.assertEqual(recommended['candidateId'], 'b')
        self.assertEqual(recommended['agent'], 'codex')
        self.assertEqual(recommended['worker']['candidateId'], 'b')
        self.assertEqual(recommended['mentor']['candidateId'], 'a')
        self.assertEqual(recommended['mentor']['poolId'], 'pool')

    def test_candidate_granular_selectors_pair_models(self):
        # Issue #561: `agent:modelId` entries select one model under an agent,
        # not every candidate that agent owns.
        plan = planner.build_plan(snapshot(
            authorization=self.mentored(workerAgents=None, mentorAgents=None,
                                        workerCandidates=['pi:model'],
                                        mentorCandidates=['codex:model2']),
            issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'})]))
        recommended = plan['recommended']
        self.assertEqual(recommended['launchMode'], 'mentored')
        self.assertEqual(recommended['worker']['candidateId'], 'a')
        self.assertEqual(recommended['mentor']['candidateId'], 'b')
        self.assertEqual(recommended['mentor']['modelId'], 'model2')

        # A `:` entry also matches candidateId verbatim, even when it is not
        # the `agent:modelId` spelling.
        rows = [
            {'candidateId': 'worker:cand', 'agent': 'devin', 'profile': 'default',
             'modelId': 'swe-2-flash', 'poolId': 'pool', 'eligible': True,
             'skipReasons': [], 'summary': 'fast'},
            {'candidateId': 'mentor:cand', 'agent': 'codex', 'profile': 'deep',
             'modelId': 'gpt-strong', 'poolId': 'pool2', 'eligible': True,
             'skipReasons': [], 'summary': 'strong'},
        ]
        decision = quota(selected='worker:cand', rankedCandidates=rows)
        granular = planner.build_plan(snapshot(
            authorization=self.mentored(workerAgents=None, mentorAgents=None,
                                        workerCandidates=['worker:cand'],
                                        mentorCandidates=['mentor:cand']),
            quotaDecision=decision,
            issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'})]))
        recommended = granular['recommended']
        self.assertEqual(recommended['launchMode'], 'mentored')
        self.assertEqual(recommended['worker']['candidateId'], 'worker:cand')
        self.assertEqual(recommended['mentor']['candidateId'], 'mentor:cand')
        self.assertEqual(recommended['mentor']['profile'], 'deep')

    def test_candidate_selector_forms(self):
        # `agent:modelId` and bare `agent` both name the worker row.
        for selector in ('pi:model', 'pi'):
            with self.subTest(selector=selector):
                plan = planner.build_plan(snapshot(
                    authorization=self.mentored(workerAgents=None,
                                                workerCandidates=[selector]),
                    issues=[issue(1, taskTier={'tier': 'heavy',
                                               'source': 'label'})]))
                self.assertEqual(plan['recommended']['launchMode'], 'mentored')
                self.assertEqual(plan['recommended']['worker']['candidateId'], 'a')

    def test_candidate_selector_without_match_falls_back(self):
        plan = planner.build_plan(snapshot(
            authorization=self.mentored(workerAgents=None,
                                        workerCandidates=['pi:other-model']),
            issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'})]))
        self.assertEqual(plan['recommended']['launchMode'], 'single')
        self.assertEqual(plan['recommended']['launchModeReason']['detail'], 'worker')

    def test_parallel_mentor_decision(self):
        launches = [{'clientMutationId': 'first', 'terminalHandle': 'term-1'}]
        auth = self.mentored()
        auth.update(schedulerCapacity={'poolId': 'pool', 'currentActive': 1,
                                       'maxActive': 2, 'reason': None},
                    parallelConstraint={'poolId': 'pool', 'launches': launches})
        constrained = quota()
        constrained['poolSnapshots']['pool'].update(
            activeInFlight=1, maxConcurrency=2, autoEvolveInFlight=launches)
        constrained['rankedCandidates'][1].update(
            eligible=False, skipReasons=['auto_evolve_pool_excluded'])
        for tier in ('standard', 'heavy'):
            data = snapshot(authorization=auth, quotaDecision=constrained,
                            issues=[issue(2, taskTier={'tier': tier, 'source': 'label'})])
            if tier == 'heavy':
                data['workerQuotaDecision'] = constrained
            for state in ('healthy', 'held', 'cooldown', 'future', 'expired'):
                with self.subTest(tier=tier, state=state):
                    mentor = quota(selected='b')
                    pool = mentor['poolSnapshots']['pool2']
                    if state == 'held':
                        pool['admission'] = {'status': 'held'}
                    elif state == 'cooldown':
                        pool['cooldownUntil'] = NOW + 1000
                    elif state in ('future', 'expired'):
                        mentor['decidedAt'] = NOW + 1 if state == 'future' else 0
                    result = planner.build_plan(dict(data, mentorQuotaDecision=mentor))
                    pick = result['recommended']
                    self.assertEqual(pick['poolId'], 'pool')
                    if state == 'healthy':
                        self.assertEqual(pick['launchMode'], 'mentored')
                        self.assertEqual(pick['mentor']['poolId'], 'pool2')
                    else:
                        self.assertEqual(pick['launchMode'], 'single')

    def test_worker_quota_decision_supplies_stepped_down_candidates(self):
        # Issue #561: the Worker half of a mentored pair comes from the
        # stepped-down quota decision while the Mentor stays on the issue tier.
        heavy = quota(selected='b', rankedCandidates=[
            {'candidateId': 'b', 'agent': 'codex', 'profile': 'default',
             'modelId': 'model2', 'poolId': 'pool2', 'eligible': True,
             'skipReasons': [], 'summary': 'mentor-only'}])
        plan = planner.build_plan(snapshot(
            authorization=self.mentored(tiers=['heavy']),
            quotaDecision=heavy, workerQuotaDecision=quota(),
            issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'})]))
        recommended = plan['recommended']
        self.assertEqual(recommended['launchMode'], 'mentored')
        self.assertEqual(recommended['candidateId'], 'a')
        self.assertEqual(recommended['worker']['candidateId'], 'a')
        self.assertEqual(recommended['mentor']['candidateId'], 'b')
        self.assertEqual(recommended['taskTier']['tier'], 'heavy')

    @staticmethod
    def _devin_rows():
        # Issue #561 AC#2: one agent may staff both roles when the models and
        # pools differ — devin:swe-2-flash works, devin:gemini-4-neon mentors.
        flash = {'candidateId': 'devin-flash', 'agent': 'devin',
                 'profile': 'default', 'modelId': 'swe-2-flash',
                 'poolId': 'devin_free_models', 'eligible': True,
                 'skipReasons': [], 'summary': 'fast worker'}
        neon = {'candidateId': 'devin-neon', 'agent': 'devin',
                'profile': 'default', 'modelId': 'gemini-4-neon',
                'poolId': 'devin_code_plan', 'eligible': True,
                'skipReasons': [], 'summary': 'strong mentor'}
        return flash, neon

    @staticmethod
    def _devin_pool(pool_id):
        return {'poolId': pool_id, 'observedAt': NOW - 1000,
                'source': 'live_quota', 'isStale': False, 'activeInFlight': 0,
                'admission': {'status': 'admitted'},
                'primaryWindow': None, 'secondaryWindow': None}

    def _devin_decision(self, selected, rows, tier='standard'):
        return quota(selected=selected, taskTier=tier, rankedCandidates=rows,
                     poolSnapshots={pool_id: self._devin_pool(pool_id)
                                    for pool_id in
                                    {row['poolId'] for row in rows}})

    def test_same_agent_models_pair_across_pools_and_tiers(self):
        flash, neon = self._devin_rows()
        policy = self.mentored(tiers=['standard', 'heavy'], workerAgents=None,
                               mentorAgents=None,
                               workerCandidates=['devin:swe-2-flash'],
                               mentorCandidates=['devin:gemini-4-neon'])
        # standard: both candidates sit in the one issue-tier decision and the
        # host's own top-1 is the mentor candidate.
        standard = self._devin_decision('devin-neon', [neon, flash])
        plan = planner.build_plan(snapshot(
            authorization=policy, quotaDecision=standard,
            issues=[issue(1, taskTier={'tier': 'standard', 'source': 'label'})]))
        recommended = plan['recommended']
        self.assertEqual(recommended['launchMode'], 'mentored')
        self.assertEqual(recommended['candidateId'], 'devin-flash')
        self.assertEqual(recommended['worker']['candidateId'], 'devin-flash')
        self.assertEqual(recommended['worker']['modelId'], 'swe-2-flash')
        self.assertEqual(recommended['mentor']['candidateId'], 'devin-neon')
        self.assertEqual(recommended['mentor']['modelId'], 'gemini-4-neon')
        self.assertEqual(recommended['mentor']['poolId'], 'devin_code_plan')
        # heavy: the Worker half comes from the stepped-down decision while
        # the Mentor stays on the heavy one.
        heavy = self._devin_decision('devin-neon', [neon], tier='heavy')
        stepped = self._devin_decision('devin-flash', [flash, neon])
        plan = planner.build_plan(snapshot(
            authorization=policy, quotaDecision=heavy,
            workerQuotaDecision=stepped,
            issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'})]))
        recommended = plan['recommended']
        self.assertEqual(recommended['launchMode'], 'mentored')
        self.assertEqual(recommended['candidateId'], 'devin-flash')
        self.assertEqual(recommended['worker']['candidateId'], 'devin-flash')
        self.assertEqual(recommended['mentor']['candidateId'], 'devin-neon')
        self.assertEqual(recommended['taskTier']['tier'], 'heavy')

    def test_heavy_pair_failure_degrades_to_heavy_tier_candidate(self):
        # Issue #561 AC#4: when the mentored pair cannot form on a heavy
        # dispatch, the single fallback keeps the issue-tier (heavy) quota
        # decision — a standard-only Worker candidate must never leak onto
        # the heavy single launch.
        flash, _neon = self._devin_rows()
        heavy_only = {'candidateId': 'heavy-codex', 'agent': 'codex',
                      'profile': 'default', 'modelId': 'gpt-heavy',
                      'poolId': 'pool2', 'eligible': True,
                      'skipReasons': [], 'summary': 'heavy only'}
        heavy = self._devin_decision('heavy-codex', [heavy_only], tier='heavy')
        stepped = self._devin_decision('devin-flash', [flash])
        plan = planner.build_plan(snapshot(
            authorization=self.mentored(tiers=['heavy'], workerAgents=None,
                                        mentorAgents=None,
                                        workerCandidates=['devin:swe-2-flash'],
                                        mentorCandidates=['devin:gemini-4-neon']),
            quotaDecision=heavy, workerQuotaDecision=stepped,
            issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'})]))
        recommended = plan['recommended']
        self.assertEqual(recommended['launchMode'], 'single')
        self.assertEqual(recommended['launchModeReason']['code'],
                         'mentor_unavailable_fallback_single')
        self.assertEqual(recommended['candidateId'], 'heavy-codex')
        self.assertEqual(recommended['agent'], 'codex')
        self.assertEqual(recommended['poolId'], 'pool2')
        self.assertNotIn('worker', recommended)
        self.assertNotIn('mentor', recommended)

    def test_explicit_candidate_forces_single_without_overriding(self):
        # explicitCandidate pins the launch candidate; mentored must fail
        # closed to single rather than silently substituting the pair's
        # worker for the operator's named candidate.
        auth = self.mentored()
        auth['explicitCandidate'] = dict(PlanExplicitCandidateTests.CANDIDATE_A)
        decision = quota(autoEvolveCandidate=dict(PlanExplicitCandidateTests.CANDIDATE_A))
        plan = planner.build_plan(snapshot(
            authorization=auth, quotaDecision=decision,
            issues=[issue(1, taskTier={'tier': 'heavy', 'source': 'label'})]))
        recommended = plan['recommended']
        self.assertEqual(recommended['launchMode'], 'single')
        self.assertEqual(recommended['launchModeReason']['code'],
                         'explicit_candidate_forces_single')
        self.assertEqual(recommended['selection'], 'explicit')
        self.assertEqual(recommended['candidateId'], 'a')
        self.assertNotIn('worker', recommended)
        self.assertNotIn('mentor', recommended)

    def test_enabled_false_is_identical_to_unconfigured(self):
        off = authorization(mentored={'enabled': False, 'tiers': ['heavy']})
        normalized = planner.normalize_snapshot(snapshot(authorization=off))
        self.assertNotIn('mentored', normalized['authorization'])
        annotated = issue(1, taskTier={'tier': 'heavy', 'source': 'label'})
        plan_off = planner.build_plan(snapshot(authorization=off,
                                               issues=[annotated]))
        plan_plain = planner.build_plan(snapshot(issues=[annotated]))
        self.assertEqual(plan_off['planDigest'], plan_plain['planDigest'])
        self.assertNotIn('launchMode', plan_off['recommended'])

    def test_mentored_policy_is_validated(self):
        for bad in ({'tiers': ['enormous']}, {'tiers': []},
                    {'tiers': ['heavy'], 'workerAgents': 'pi'},
                    {'tiers': ['heavy'], 'workerCandidates': 'pi'},
                    {'tiers': ['heavy'], 'workerAgents': ['pi'],
                     'workerCandidates': ['a']},
                    {'tiers': ['heavy'], 'mentorAgents': ['codex'],
                     'mentorCandidates': ['b']},
                    {'enabled': 'yes', 'tiers': ['heavy']},
                    'mentored'):
            with self.subTest(bad=bad):
                with self.assertRaises(planner.PlanError):
                    planner.build_plan(snapshot(
                        authorization=authorization(mentored=bad)))

    def test_issue_annotations_are_validated(self):
        for overrides in ({'taskTier': {'tier': 'enormous', 'source': 'label'}},
                          {'taskTier': {'tier': 'heavy', 'source': 'guessed'}},
                          {'launchModeOverride': 'swarm'}):
            with self.subTest(overrides=overrides):
                with self.assertRaises(planner.PlanError):
                    planner.build_plan(snapshot(
                        authorization=self.mentored(),
                        issues=[issue(1, **overrides)]))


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

    def test_non_bool_auto_label_task_tier_fails_closed_before_any_rpc(self):
        # Issue #555: the judge-hint label opt-in must be a real bool; any
        # other present value rejects the authorization before the first RPC.
        transport = FakeTransport()
        args = self.live_args()
        Path(args.authorization_file).write_text(json.dumps(
            authorization(autoLabelTaskTier='yes')))
        with self.assertRaisesRegex(self.entry.RpcError,
                                    'authorization_auto_label_task_tier_invalid'):
            self.entry.collect_snapshot(args, transport,
                                        clock=lambda: 1_700_000_000.0)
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

    def test_judge_task_tier_reaches_mentored_launch_mode(self):
        # Issue #553: launch-mode annotation must run after the goal judge so
        # resolve_dispatch sees goalJudgement.taskTier; a judge-heavy issue
        # with no task-tier label launches mentored under tiers=['heavy'].
        transport = FakeTransport(issues=self.issue_items(1))
        goals = self.goals_doc()

        def judge(payload):
            if 'candidates' in payload:
                return self._rank_answer(payload)
            return {'goalId': 'g-speed', 'reason': 'serves speed',
                    'taskTier': 'heavy', 'tierReason': 'broad refactor'}

        args = self.live_args()
        Path(args.authorization_file).write_text(json.dumps(
            authorization(mentored={'tiers': ['heavy']})))
        snapshot = self.entry.collect_snapshot(
            args, transport, clock=lambda: 1_700_000_001.0,
            goals=goals, state_dir=self.root, judge_config=judge)
        record = snapshot['issues'][0]
        self.assertEqual(record['taskTier'], {
            'tier': 'heavy', 'source': 'judge',
            'reason': 'no_tier_label; judge: broad refactor'})
        plan = planner.build_plan(snapshot, goals=goals)
        self.assertEqual(item(plan, 1)['launchMode'], 'mentored')
        self.assertEqual(plan['recommended']['launchMode'], 'mentored')
        self.assertEqual(plan['recommended']['taskTier'], plan['taskTier'])
        self.assertEqual(plan['taskTier']['tier'], 'heavy')
        self.assertEqual(plan['taskTier']['source'], 'judge')

        # Both opt-out branches annotate nothing even under a heavy verdict.
        for mentored in (None, {'enabled': False, 'tiers': ['heavy']}):
            with self.subTest(mentored=mentored):
                off_args = self.live_args()
                Path(off_args.authorization_file).write_text(json.dumps(
                    authorization(**({'mentored': mentored}
                                     if mentored is not None else {}))))
                off = self.entry.collect_snapshot(
                    off_args, transport, clock=lambda: 1_700_000_050.0,
                    goals=goals, state_dir=self.root, judge_config=judge)
                row = off['issues'][0]
                self.assertNotIn('taskTier', row)
                self.assertNotIn('launchModeOverride', row)
                off_plan = planner.build_plan(off, goals=goals)
                self.assertNotIn('launchMode', off_plan['recommended'])

    def test_parallel_mentor_after_single_skip(self):
        launches = [{'clientMutationId': 'first', 'terminalHandle': 'term-1'}]
        auth = authorization(
            mentored={'tiers': ['standard']},
            schedulerCapacity={'poolId': 'pool', 'currentActive': 1, 'maxActive': 2},
            parallelConstraint={'poolId': 'pool', 'launches': launches})
        constrained = quota()
        constrained['poolSnapshots']['pool'].update(
            activeInFlight=1, maxConcurrency=2, autoEvolveInFlight=launches)
        constrained['rankedCandidates'][1].update(eligible=False)
        data = snapshot(authorization=auth, quotaDecision=constrained,
                        capabilities=[self.entry.POOL_CONSTRAINT_CAPABILITY],
                        issues=[issue(n, labels=['agent-ready', 'task-tier:' + tier],
                                      taskTier={'tier': tier, 'source': 'label'})
                                for n, tier in ((1, 'light'), (2, 'standard'))])
        transport = FakeTransport()
        transport.quota_router = lambda params: (
            constrained if 'autoEvolvePoolConstraint' in params else quota())
        frozen = self.entry._with_dispatch_tier(
            self.live_args(), transport, lambda: NOW / 1000, data)
        self.assertEqual(transport.calls[-1][1], {'mode': 'auto', 'taskTier': 'standard'})
        pick = planner.build_plan(frozen, exclude_issues={1})['recommended']
        self.assertEqual((pick['issue'], pick['launchMode']), (2, 'mentored'))

    def test_mentored_heavy_reads_worker_quota_one_tier_down(self):
        # Issue #561: a mentored heavy dispatch pays a second quota read at
        # standard for the Worker; the Mentor and single fallback stay heavy.
        transport = FakeTransport(issues=self.issue_items(
            1, overrides={1: {'labels': ['agent-ready', 'task-tier:heavy']}}))
        args = self.live_args()
        Path(args.authorization_file).write_text(json.dumps(
            authorization(mentored={'tiers': ['heavy']})))
        snapshot = self.entry.collect_snapshot(
            args, transport, clock=lambda: 1_700_000_001.0)
        self.assertEqual(snapshot['dispatchTier']['tier'], 'heavy')
        self.assertEqual(snapshot['issues'][0]['taskTier']['tier'], 'heavy')
        recommends = [params for method, params in transport.calls
                      if method == 'agent.quota.recommend']
        self.assertEqual([params.get('taskTier') for params in recommends],
                         [None, 'heavy', 'standard'])
        self.assertEqual(snapshot['workerQuotaDecision']['taskTier'], 'standard')
        plan = planner.build_plan(snapshot)
        self.assertEqual(plan['recommended']['launchMode'], 'mentored')
        self.assertEqual(plan['recommended']['worker']['agent'], 'pi')
        self.assertEqual(plan['recommended']['mentor']['agent'], 'codex')

        # Opted-out mentored never pays the stepped-down read.
        mark = len(transport.calls)
        off_args = self.live_args()
        Path(off_args.authorization_file).write_text(json.dumps(
            authorization(mentored={'enabled': False, 'tiers': ['heavy']})))
        off = self.entry.collect_snapshot(
            off_args, transport, clock=lambda: 1_700_000_050.0)
        self.assertNotIn('workerQuotaDecision', off)
        off_recommends = [params.get('taskTier') for method, params in
                          transport.calls[mark:]
                          if method == 'agent.quota.recommend']
        self.assertEqual(off_recommends, [None, 'heavy'])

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
        # Issue #534: a body dependency may trigger one bounded state probe
        # per unresolved number. #439/#438/#437 are cache- or authorization-
        # pinned and #436 is still open, so #999 is the only probe; its
        # refused read fails closed and stays unverified.
        workitem = [params for method, params in transport.calls
                    if method == 'github.workItem']
        self.assertEqual(workitem, [{'repo': repo, 'type': 'issue', 'number': 999}])
        self.assertEqual(snap['dependencyRefresh'],
                         {'queried': 1, 'refreshed': 0, 'failed': 1, 'capped': False})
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

    def dep_transport(self, body, dep_state=None):
        return FakeTransport(
            issues=self.issue_items(440, overrides={440: {'body': body}}),
            details={440: {'body': body, 'assignees': [], 'timelineItems': []}},
            pr_states=({99: {'number': 99, 'state': dep_state,
                             'title': 'Dep',
                             'url': 'https://github.com/example/project/issues/99'}}
                       if dep_state else {}))

    def test_dependency_refresh_reads_departed_prerequisite_and_unblocks(self):
        # #534: #99 was cached `open` while listed; once it closes it leaves
        # the open listing, so collect probes github.workItem, records the
        # verified `closed`, and the downstream issue becomes eligible.
        import auto_evolve_scheduler as scheduler

        repo = authorization()['repo']
        scheduler.record_dependency_states(self.root, repo, [
            {'issue': 99, 'state': 'open', 'source': 'snapshot_issue',
             'observedAt': NOW - 1000}], at=NOW - 1000)
        body = 'Depends on #99\n\nAcceptance:\n- done'
        transport = self.dep_transport(body, dep_state='closed')
        args = self.live_args(state_dir=str(self.root))
        snap = self.entry.collect_snapshot(args, transport,
                                           clock=lambda: 1_700_000_001.0,
                                           state_dir=self.root)
        workitem = [params for method, params in transport.calls
                    if method == 'github.workItem']
        self.assertEqual(workitem, [{'repo': repo, 'type': 'issue', 'number': 99}])
        self.assertEqual(snap['dependencyStates'].get('99'), 'closed')
        self.assertEqual(snap['dependencyRefresh'],
                         {'queried': 1, 'refreshed': 1, 'failed': 0, 'capped': False})
        entry = json.loads((self.root / 'dependency-states.json').read_text())[
            'repos'][repo]['99']
        self.assertEqual((entry['state'], entry['source']),
                         ('closed', 'dependency_refresh'))
        plan = planner.build_plan(snap)
        self.assertEqual(item(plan, 440)['state'], 'eligible')

        # A resolved dependency never re-probes: the cached `closed` answers.
        transport2 = self.dep_transport(body, dep_state='closed')
        snap2 = self.entry.collect_snapshot(args, transport2,
                                            clock=lambda: 1_700_000_002.0,
                                            state_dir=self.root)
        self.assertNotIn('github.workItem', transport2.methods())
        self.assertNotIn('dependencyRefresh', snap2)
        self.assertEqual(snap2['dependencyStates'].get('99'), 'closed')

    def test_dependency_refresh_failure_stays_unverified_not_open(self):
        # #534 fail-closed: a refused probe must not fabricate `closed`, must
        # not crash collect, and the stale cached `open` must not resurface
        # as `dependency_open` — the dep reads `dependency_unverified`.
        import auto_evolve_scheduler as scheduler

        repo = authorization()['repo']
        scheduler.record_dependency_states(self.root, repo, [
            {'issue': 99, 'state': 'open', 'source': 'snapshot_issue',
             'observedAt': NOW - 1000}], at=NOW - 1000)
        transport = self.dep_transport('Depends on #99\n\nAcceptance:\n- done')
        args = self.live_args(state_dir=str(self.root))
        snap = self.entry.collect_snapshot(args, transport,
                                           clock=lambda: 1_700_000_001.0,
                                           state_dir=self.root)
        self.assertEqual(snap['dependencyRefresh'],
                         {'queried': 1, 'refreshed': 0, 'failed': 1, 'capped': False})
        self.assertNotIn('99', snap['dependencyStates'])
        plan = planner.build_plan(snap)
        reasons = [reason['code'] for reason in item(plan, 440)['reasons']]
        self.assertIn('dependency_unverified', reasons)
        self.assertNotIn('dependency_open', reasons)
        # The stale cache entry is untouched, so the next round retries.
        entry = json.loads((self.root / 'dependency-states.json').read_text())[
            'repos'][repo]['99']
        self.assertEqual(entry['state'], 'open')

    def test_dependency_refresh_is_deduped_and_capped(self):
        # #534: referenced deps are a set (duplicates collapse) and one round
        # probes at most DEPENDENCY_REFRESH_LIMIT numbers; the rest retry on
        # the next collect.
        body = '\n'.join('Depends on #%d' % number
                         for number in range(2000, 2026)) \
            + '\n\nAcceptance:\n- done'
        transport = self.dep_transport(body)
        args = self.live_args(state_dir=str(self.root))
        snap = self.entry.collect_snapshot(args, transport,
                                           clock=lambda: 1_700_000_001.0,
                                           state_dir=self.root)
        calls = [params['number'] for method, params in transport.calls
                 if method == 'github.workItem']
        self.assertEqual(len(calls), self.entry.DEPENDENCY_REFRESH_LIMIT)
        self.assertEqual(len(set(calls)), len(calls))
        self.assertEqual(calls, sorted(calls))
        self.assertEqual(snap['dependencyRefresh'],
                         {'queried': self.entry.DEPENDENCY_REFRESH_LIMIT,
                          'refreshed': 0, 'failed': self.entry.DEPENDENCY_REFRESH_LIMIT,
                          'capped': True})

    def test_dependency_refresh_collects_all_comma_separated_dependencies(self):
        body = 'Depends on: #701, #703, #718\n\nAcceptance:\n- done'
        transport = FakeTransport(
            issues=self.issue_items(717, overrides={717: {'body': body}}),
            details={717: {'body': body, 'assignees': [], 'timelineItems': []}},
            pr_states={
                701: {'number': 701, 'state': 'closed', 'title': 'Dep 701',
                      'url': 'https://github.com/example/project/issues/701'},
                703: {'number': 703, 'state': 'open', 'title': 'Dep 703',
                      'url': 'https://github.com/example/project/issues/703'},
                718: {'number': 718, 'state': 'closed', 'title': 'Dep 718',
                      'url': 'https://github.com/example/project/issues/718'},
            })
        args = self.live_args(state_dir=str(self.root))
        snap = self.entry.collect_snapshot(args, transport,
                                           clock=lambda: 1_700_000_001.0,
                                           state_dir=self.root)
        probed = [params['number'] for method, params in transport.calls
                  if method == 'github.workItem']
        self.assertEqual(probed, [701, 703, 718])
        plan = planner.build_plan(snap)
        self.assertEqual(item(plan, 717)['dependencies'], [701, 703, 718])
        self.assertEqual(item(plan, 717)['state'], 'waiting')
        self.assertEqual(item(plan, 717)['reasons'],
                         [{'code': 'dependency_open', 'detail': [703]}])
        self.assertIsNone(plan['recommended'])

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

    def test_mentored_collect_annotates_tier_and_override_for_replay(self):
        # Issue #525: under a mentored authorization, collect resolves each
        # issue's task tier through task_tier.resolve_dispatch and the
        # launch file's per-issue facts override once, so the frozen
        # snapshot — and any replay — carries the same routing inputs.
        auth_path = self.root / 'auth-mentored.json'
        auth_path.write_text(json.dumps(authorization(mentored=dict(
            PlanMentoredTests.POLICY))))
        launch = self.root / 'launch.json'
        launch.write_text(json.dumps({
            'facts': {'1': {'launchMode': 'mentored'}},
            'taskTierVerdicts': {'1': {'tier': 'heavy', 'reason': 'broad scope',
                                       'inputDigest': 'not-the-real-digest'}}}))
        args = self.live_args(launch_file=str(launch),
                              authorization_file=str(auth_path))
        transport = FakeTransport()
        collected = self.entry.collect_snapshot(
            args, transport, clock=lambda: 1_700_000_001.0)
        record = collected['issues'][0]
        # No task-tier label and a stale verdict digest: dispatch falls back
        # to standard, and the annotation records exactly that decision.
        self.assertEqual(record['taskTier']['tier'], 'standard')
        self.assertEqual(record['taskTier']['source'], 'default')
        self.assertEqual(record['launchModeOverride'], 'mentored')
        # The same frozen snapshot replays to the mentored plan with no
        # second read of the launch file.
        plan = planner.build_plan(collected)
        self.assertEqual(plan['recommended']['launchMode'], 'mentored')
        self.assertEqual(plan['recommended']['taskTier']['tier'], 'standard')
        self.assertEqual(plan['recommended']['worker']['agent'], 'pi')
        self.assertEqual(plan['recommended']['mentor']['agent'], 'codex')

    def test_unconfigured_collect_leaves_issues_unannotated(self):
        transport = FakeTransport()
        collected = self.entry.collect_snapshot(
            self.live_args(), transport, clock=lambda: 1_700_000_001.0)
        self.assertNotIn('taskTier', collected['issues'][0])
        self.assertNotIn('launchModeOverride', collected['issues'][0])
        plan = planner.build_plan(collected)
        self.assertNotIn('launchMode', plan['recommended'])

    def test_plan_cli_accepts_launch_file_for_mentored_inputs(self):
        # Issue #525: the read-only preview CLI can now take the private
        # launch file so facts/taskTierVerdicts reach collect; replay of a
        # frozen snapshot ignores it because the snapshot already carries
        # the resolved annotations.
        launch = self.root / 'launch.json'
        launch.write_text(json.dumps({'facts': {'1': {'launchMode': 'single'}}}))
        snapshot_path = self.root / 'snapshot.json'
        snapshot_path.write_text(json.dumps(snapshot()))
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(self.entry.main([
                '--snapshot', str(snapshot_path),
                '--launch-file', str(launch)]), 0)
        self.assertEqual(json.loads(out.getvalue())['status'], 'ready')


if __name__ == '__main__':
    unittest.main()
