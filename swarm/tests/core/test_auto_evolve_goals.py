"""AE-14 goals config, versioned store, read-only comparison and stats.

Every test is offline: frozen snapshots, temp state dirs and the lifecycle
fixture. Goals never change admission — the tests assert the baseline
``recommended`` is untouched and only the ``goals`` section re-orders.
"""

import importlib.util
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

import auto_evolve_goals as goals
import auto_evolve_lifecycle as lifecycle
import auto_evolve_plan as planner
from auto_evolve_fixture import (LifecycleCase, params as ledger_params,
                                 snapshot as quota_snapshot, window)
from auto_evolve_plan_fixture import NOW, issue, snapshot

SCRIPTS = Path(__file__).resolve().parents[2] / 'skills' / 'auto-evolve' / 'scripts'
SHA = 'c' * 40


def goals_doc(*entries):
    """A normalized caller-supplied goals document for build_plan."""
    return goals.normalize_document(
        {'version': 7, 'at': NOW, 'updatedBy': 'test', 'goals': list(entries)})


def goal(goal_id, *, priority='P2', labels=(), keywords=(), deferred=False,
         reason=None, title=None):
    entry = {'id': goal_id, 'title': title or goal_id, 'priority': priority,
             'match': {'labels': list(labels), 'keywords': list(keywords)}}
    if deferred:
        entry['deferred'] = True
        entry['reason'] = reason or 'paused by operator'
    return entry


def ranking_row(plan, number):
    return next(row for row in plan['goals']['ranking'] if row['issue'] == number)


class GoalsStoreTests(LifecycleCase):
    def test_save_appends_versions_and_current_returns_last(self):
        first = goals.save(self.root, [goal('g1', keywords=['alpha'])],
                           at=NOW, actor='alice', repo='id:repo-test')
        second = goals.save(self.root, [goal('g2', keywords=['beta'])],
                            at=NOW + 1000, actor='bob')
        self.assertEqual((first['version'], second['version']), (1, 2))
        self.assertEqual(goals.current(self.root)['version'], 2)
        self.assertEqual([item['version'] for item in goals.versions(self.root)],
                         [1, 2])
        self.assertEqual(goals.stored_repo(self.root), 'id:repo-test')
        self.assertEqual(goals.current(self.root)['updatedBy'], 'bob')
        # The stored file is plain JSON with the version list intact.
        stored = json.loads((self.root / 'goals.json').read_text())
        self.assertEqual(stored['schemaVersion'], goals.SCHEMA_VERSION)
        self.assertEqual(len(stored['versions']), 2)

    def test_authoritative_flag_is_per_version_and_defaults_off(self):
        goals.save(self.root, [goal('g1', keywords=['x'])],
                   at=NOW, repo='id:repo-test')
        goals.save(self.root, [goal('g2', keywords=['y'])],
                   at=NOW + 1000, authoritative=True)
        history = goals.versions(self.root)
        self.assertEqual([item['authoritative'] for item in history], [False, True])
        self.assertIs(goals.current(self.root)['authoritative'], True)
        summary = goals.project_summary(self.root, repo='id:repo-test')
        self.assertEqual([item['authoritative']
                          for item in summary['stats']['versions']],
                         [False, True])
        self.assertIs(goals.public_goals(history[1])['authoritative'], True)
        # A non-boolean switch is refused, never coerced.
        for bad in ('yes', 1, 0):
            with self.subTest(bad=bad), self.assertRaises(goals.GoalsError):
                goals.save(self.root, [goal('g3', keywords=['z'])],
                           authoritative=bad)
        with self.assertRaises(goals.GoalsError):
            goals.normalize_document({'goals': [], 'authoritative': 'on'})

    def test_repo_tag_is_sticky(self):
        goals.save(self.root, [goal('g1', keywords=['x'])], repo='id:a')
        goals.save(self.root, [goal('g2', keywords=['y'])], repo='id:a')
        with self.assertRaisesRegex(goals.GoalsError, 'goals_repo_mismatch'):
            goals.save(self.root, [goal('g3', keywords=['z'])], repo='id:b')

    def test_normalization_refusals(self):
        bad_goal_lists = (
            [{'id': 'g', 'title': 't', 'priority': 'P9',
              'match': {'keywords': ['x']}}],
            [{'id': 'g', 'title': 't', 'priority': 'P2',
              'match': {'keywords': ['x']}, 'deferred': True}],
            [{'id': 'g', 'title': 't', 'priority': 'P2',
              'match': {'keywords': ['x']}, 'reason': 'why'}],
            [{'id': 'g', 'title': 't', 'priority': 'P2',
              'match': {'keywords': ['x']}},
             {'id': 'g', 'title': 't2', 'priority': 'P2',
              'match': {'keywords': ['y']}}],
            'not-a-list',
            ['not', 'a', 'dict'],
        )
        for payload in bad_goal_lists:
            with self.subTest(payload=payload):
                with self.assertRaises(goals.GoalsError):
                    goals.normalize_goals(payload)

    def test_keywords_only_and_empty_match_remain_compatible_but_marked_deprecated(self):
        entries = [
            {'id': 'g-old', 'title': 'Old keyword goal', 'priority': 'P2',
             'match': {'keywords': ['hot path']}},
            {'id': 'g-semantic', 'title': 'Semantic goal', 'priority': 'P1',
             'match': {}},
        ]
        normalized = goals.normalize_goals(entries)
        self.assertEqual(normalized[0]['match']['labels'], [])
        self.assertEqual(normalized[0]['match']['keywords'], ['hot path'])
        self.assertEqual(normalized[0]['match']['deprecated'], ['keywords'])
        self.assertEqual(normalized[1]['match']['labels'], [])
        self.assertEqual(normalized[1]['match']['keywords'], [])
        # A keywords-only stored document still loads normally.
        goals.save(self.root, entries, at=NOW)
        document, error = goals.load_for_plan(self.root)
        self.assertIsNone(error)
        self.assertEqual([g['id'] for g in document['goals']], ['g-old', 'g-semantic'])

    def test_load_for_plan_reads_the_store_once(self):
        goals.save(self.root, [goal('g1', keywords=['x'])], at=NOW)
        from unittest import mock
        with mock.patch.object(goals, '_read_store', wraps=goals._read_store) as reader:
            document, error = goals.load_for_plan(self.root)
        self.assertIsNone(error)
        self.assertEqual(document['version'], 1)
        self.assertEqual(reader.call_count, 1)

    def test_corrupt_store_is_a_goals_error_not_a_silent_empty(self):
        (self.root / 'goals.json').write_text('{not json')
        with self.assertRaises(goals.GoalsError):
            goals.versions(self.root)
        # ...but the plan path degrades to a named error instead of raising.
        document, error = goals.load_for_plan(self.root)
        self.assertIsNone(document)
        self.assertIsInstance(error, str)

    def test_symlinked_store_is_refused(self):
        target = self.root / 'elsewhere.json'
        target.write_text(json.dumps({'schemaVersion': 1, 'versions': []}))
        (self.root / 'goals.json').symlink_to(target)
        with self.assertRaisesRegex(goals.GoalsError, 'goals_symlink_refused'):
            goals.versions(self.root)

    def test_symlinked_temporary_file_is_not_followed(self):
        # A pre-existing temp symlink must not become a write through to its target.
        victim = self.root / 'victim.txt'
        victim.write_text('untouched')
        (self.root / 'goals.json.tmp').symlink_to(victim)
        goals.save(self.root, [goal('g1', keywords=['x'])], at=NOW)
        self.assertEqual(victim.read_text(), 'untouched')
        self.assertEqual(goals.current(self.root)['goals'][0]['id'], 'g1')

    def test_lone_surrogate_and_deep_nesting_do_not_escape(self):
        with self.assertRaises(goals.GoalsError):
            goals.normalize_goals([goal('g1', title='bad\ud800')])
        (self.root / 'goals.json').write_text('[' * 100000)
        document, error = goals.load_for_plan(self.root)
        self.assertIsNone(document)
        self.assertIsInstance(error, str)

    def test_load_for_plan_refuses_a_store_tagged_for_another_repo(self):
        goals.save(self.root, [goal('g1', keywords=['x'])],
                   at=NOW, repo='id:repo-a')
        self.assertEqual(goals.load_for_plan(self.root, repo='id:repo-a')[1], None)
        document, error = goals.load_for_plan(self.root, repo='id:repo-b')
        self.assertIsNone(document)
        self.assertEqual(error, 'goals_repo_mismatch')
        summary = goals.project_summary(self.root, repo='id:repo-b')
        self.assertEqual(summary['status'], 'invalid')
        self.assertIsNone(summary['current'])
        self.assertIsNone(summary['comparison'])


class GoalsPlanTests(unittest.TestCase):
    def test_unconfigured_and_empty_states_keep_baseline(self):
        baseline = planner.build_plan(snapshot(issues=[issue(2), issue(1)]))
        self.assertEqual(baseline['recommended']['issue'], 1)
        self.assertNotIn('goal', baseline['recommended'])

        unconfigured = planner.build_plan(snapshot(issues=[issue(2), issue(1)]))
        self.assertEqual(unconfigured['goals']['status'], 'unconfigured')
        self.assertIsNone(unconfigured['goals']['ranking'])

        empty = planner.build_plan(snapshot(issues=[issue(2), issue(1)]),
                                   goals=goals_doc())
        self.assertEqual(empty['goals']['status'], 'empty')
        self.assertEqual(empty['recommended'], baseline['recommended'])

    def test_invalid_stored_config_degrades_with_named_error(self):
        plan = planner.build_plan(snapshot(), goals=None,
                                  goals_error='goals_file_unreadable')
        self.assertEqual(plan['goals']['status'], 'invalid')
        self.assertEqual(plan['goals']['error'], 'goals_file_unreadable')
        self.assertIsNone(plan['goals']['ranking'])
        self.assertEqual(plan['status'], 'ready')
        # The counts object keeps its full numeric shape even when unconfigured,
        # so the Orca snapshot schema accepts the plan section.
        self.assertEqual(set(plan['goals']['counts']), {
            'goals', 'deferred', 'admitted', 'matchedAdmitted', 'deferredHits',
            'headChanged', 'notAdmitted'})
        self.assertTrue(all(value == 0 for value in plan['goals']['counts'].values()))
        # AE-G3: a broken goals config stamps an explicit fallback marker on
        # the launch record instead of a guessed version.
        self.assertEqual(plan['recommended']['goal'],
                         {'version': None, 'fallback': 'goals_file_unreadable',
                          'authoritative': False})

    def test_active_goal_promotes_match_without_touching_recommendation(self):
        snap = snapshot(issues=[issue(1), issue(2),
                                issue(3, labels=['agent-ready', 'backend'])])
        baseline = planner.build_plan(snap)
        self.assertEqual(baseline['recommended']['issue'], 1)

        document = goals_doc(goal('g-perf', priority='P0', labels=['backend']))
        plan = planner.build_plan(snap, goals=document)
        section = plan['goals']
        self.assertEqual(section['status'], 'active')
        self.assertEqual(section['version'], 7)
        self.assertEqual([row['issue'] for row in section['ranking'][:3]], [3, 1, 2])
        self.assertEqual(ranking_row(plan, 3)['goalRank'], 1)
        self.assertEqual(ranking_row(plan, 3)['baselineRank'], 3)
        self.assertEqual(ranking_row(plan, 3)['headChange'], 'promoted')
        self.assertEqual(ranking_row(plan, 3)['primaryGoal']['id'], 'g-perf')
        self.assertTrue(ranking_row(plan, 3)['matchedGoals'][0]['via'])
        # The rule baseline still decides the launch; goals only annotate.
        self.assertEqual(plan['recommended']['issue'], 1)
        self.assertEqual({key: value for key, value in plan['recommended'].items()
                          if key != 'goal'},
                         baseline['recommended'])
        self.assertEqual(plan['recommended']['goal'],
                         {'version': 7, 'matched': False,
                          'authoritative': False, 'rankingSource': 'baseline'})
        self.assertEqual(section['counts']['matchedAdmitted'], 1)
        self.assertEqual(section['counts']['headChanged'], 3)

    def test_keywords_no_longer_match_and_agent_annotation_does(self):
        snap = snapshot(issues=[
            issue(1),
            issue(2, title='Refactor the scheduler hot path',
                  body='Acceptance:\n- faster ticks',
                  goalJudgement={'goalId': 'g-agent', 'reason': 'serves speed',
                                 'judgedAt': NOW, 'goalsVersion': 7}),
        ])
        keyword_only = goals_doc(goal('g-speed', keywords=['hot path']))
        plan = planner.build_plan(snap, goals=keyword_only)
        self.assertEqual([row['issue'] for row in plan['goals']['ranking']], [1, 2])
        self.assertEqual(ranking_row(plan, 2)['matchedGoals'], [])
        self.assertEqual(plan['goals']['counts']['matchedAdmitted'], 0)

        annotated = goals_doc(goal('g-agent', title='Speed'))
        plan = planner.build_plan(snap, goals=annotated)
        self.assertEqual([row['issue'] for row in plan['goals']['ranking']], [2, 1])
        self.assertEqual(ranking_row(plan, 2)['primaryGoal']['id'], 'g-agent')
        self.assertEqual(ranking_row(plan, 2)['matchedGoals'][0]['via'],
                         ['agent:serves speed'])
        # A pure semantic goal (match: {}) participates only via annotation.
        pure = goals_doc(goal('g-agent', title='Speed', labels=[]))
        plan = planner.build_plan(snap, goals=pure)
        self.assertEqual(ranking_row(plan, 2)['primaryGoal']['id'], 'g-agent')

    def test_annotation_for_a_different_goals_version_is_ignored(self):
        snap = snapshot(issues=[
            issue(1),
            issue(2, goalJudgement={'goalId': 'g-real', 'reason': 'old verdict',
                                    'judgedAt': NOW, 'goalsVersion': 6}),
        ])
        plan = planner.build_plan(snap, goals=goals_doc(
            goal('g-real', title='Real', labels=[])))
        self.assertEqual(ranking_row(plan, 2)['matchedGoals'], [])
        self.assertEqual(plan['goals']['counts']['matchedAdmitted'], 0)
        # A matching version (or a legacy annotation without goalsVersion)
        # still matches.
        current = snapshot(issues=[
            issue(1),
            issue(2, goalJudgement={'goalId': 'g-real', 'reason': 'current',
                                    'judgedAt': NOW, 'goalsVersion': 7}),
        ])
        plan = planner.build_plan(current, goals=goals_doc(
            goal('g-real', title='Real', labels=[])))
        self.assertEqual(ranking_row(plan, 2)['primaryGoal']['id'], 'g-real')
        legacy = snapshot(issues=[
            issue(1),
            issue(2, goalJudgement={'goalId': 'g-real', 'reason': 'legacy',
                                    'judgedAt': NOW}),
        ])
        plan = planner.build_plan(legacy, goals=goals_doc(
            goal('g-real', title='Real', labels=[])))
        self.assertEqual(ranking_row(plan, 2)['primaryGoal']['id'], 'g-real')

    def test_agent_annotation_for_unknown_goal_id_is_ignored(self):
        snap = snapshot(issues=[
            issue(1),
            issue(2, goalJudgement={'goalId': 'g-missing', 'reason': 'invented',
                                    'judgedAt': NOW, 'goalsVersion': 7}),
        ])
        plan = planner.build_plan(snap, goals=goals_doc(
            goal('g-real', title='Real', labels=[])))
        self.assertEqual(ranking_row(plan, 2)['matchedGoals'], [])
        self.assertEqual(plan['goals']['counts']['matchedAdmitted'], 0)

    def test_deferred_hit_sinks_below_unmatched(self):
        snap = snapshot(issues=[issue(1, labels=['agent-ready', 'frozen']),
                                issue(2),
                                issue(3, labels=['agent-ready', 'gamma'])])
        document = goals_doc(
            goal('g-active', priority='P0', labels=['gamma']),
            goal('g-frozen', labels=['frozen'], deferred=True,
                 reason='wait for upstream'))
        plan = planner.build_plan(snap, goals=document)
        self.assertEqual([row['issue'] for row in plan['goals']['ranking']], [3, 2, 1])
        deferred = ranking_row(plan, 1)
        self.assertTrue(deferred['deferred'])
        self.assertEqual(deferred['deferredReason'], 'wait for upstream')
        self.assertEqual(deferred['primaryGoal']['id'], 'g-frozen')
        self.assertEqual(plan['goals']['counts']['deferredHits'], 1)

    def test_goals_never_admit_excluded_or_waiting_items(self):
        snap = snapshot(issues=[
            issue(1, labels=['agent-ready', 'blocked', 'common']),
            issue(2, labels=['agent-ready', 'common'], assignees=['alice']),
            issue(3, labels=['agent-ready', 'backend', 'common'])])
        document = goals_doc(goal('g-all', priority='P0', labels=['common']))
        plan = planner.build_plan(snap, goals=document)
        for number in (1, 2):
            row = ranking_row(plan, number)
            self.assertFalse(row['admitted'])
            self.assertIsNone(row['goalRank'])
            self.assertTrue(row['reasons'])
        self.assertEqual(ranking_row(plan, 1)['state'], 'excluded')
        self.assertEqual(ranking_row(plan, 2)['state'], 'waiting')
        self.assertEqual(plan['recommended']['issue'], 3)
        # Only the admitted issue is re-ordered; the others keep baseline order.
        admitted = [row for row in plan['goals']['ranking'] if row['admitted']]
        self.assertEqual([row['issue'] for row in admitted], [3])
        self.assertEqual(plan['goals']['counts']['admitted'], 1)
        self.assertEqual(plan['goals']['counts']['notAdmitted'], 2)

    def test_goal_priority_orders_multiple_active_matches(self):
        snap = snapshot(issues=[issue(1, labels=['agent-ready', 'alpha']),
                                issue(2, labels=['agent-ready', 'beta']),
                                issue(3, labels=['agent-ready', 'gamma'])])
        document = goals_doc(
            goal('g-low', priority='P3', labels=['alpha']),
            goal('g-high', priority='P0', labels=['gamma']),
            goal('g-mid', priority='P1', labels=['beta']))
        plan = planner.build_plan(snap, goals=document)
        self.assertEqual([row['issue'] for row in plan['goals']['ranking']],
                         [3, 2, 1])
        self.assertEqual(ranking_row(plan, 3)['primaryGoal']['id'], 'g-high')
        self.assertEqual(ranking_row(plan, 2)['primaryGoal']['id'], 'g-mid')
        self.assertEqual(ranking_row(plan, 1)['primaryGoal']['id'], 'g-low')

    def test_agent_ranking_annotation_drives_goal_rank_in_observe_mode(self):
        snap = snapshot(issues=[issue(1), issue(2), issue(3)])
        snap['goalRanking'] = [
            {'issue': 3, 'reason': 'unblocks the batch'},
            {'issue': 1, 'reason': 'baseline'},
            {'issue': 2, 'reason': 'baseline'}]
        snap['goalRank'] = {'status': 'ok', 'source': 'agent',
                            'goalsVersion': 7, 'reason': None,
                            'calls': 1, 'cached': 0}
        document = goals_doc(goal('g-all', priority='P0', labels=['agent-ready']))
        plan = planner.build_plan(snap, goals=document)
        section = plan['goals']
        self.assertEqual(section['rankingSource'], 'agent')
        self.assertEqual([row['issue'] for row in section['ranking']], [3, 1, 2])
        self.assertEqual(ranking_row(plan, 3)['goalRank'], 1)
        self.assertEqual(ranking_row(plan, 3)['baselineRank'], 3)
        self.assertEqual(ranking_row(plan, 3)['headChange'], 'promoted')
        self.assertEqual(ranking_row(plan, 3)['rankReason'], 'unblocks the batch')
        # The rule baseline still decides the launch in observe mode.
        self.assertEqual(plan['recommended']['issue'], 1)

    def test_agent_ranking_missing_tail_and_stale_version_fall_back(self):
        document = goals_doc(goal('g-all', labels=['agent-ready']))
        # An annotation that names only part of the eligible set appends the
        # rest in baseline order at replay time.
        partial = snapshot(issues=[issue(1), issue(2), issue(3)])
        partial['goalRanking'] = [{'issue': 3, 'reason': 'agent pick'}]
        partial['goalRank'] = {'status': 'ok', 'source': 'agent',
                               'goalsVersion': 7}
        plan = planner.build_plan(partial, goals=document)
        self.assertEqual(plan['goals']['rankingSource'], 'agent')
        self.assertEqual([row['issue'] for row in plan['goals']['ranking']],
                         [3, 1, 2])
        self.assertIsNone(ranking_row(plan, 1)['rankReason'])
        # A goalsVersion mismatch makes the stored order stale: it is ignored
        # and the failed/stale attempt reports baseline_fallback.
        stale = snapshot(issues=[issue(1), issue(2), issue(3)])
        stale['goalRanking'] = [{'issue': 3, 'reason': 'old version'}]
        stale['goalRank'] = {'status': 'ok', 'source': 'agent',
                             'goalsVersion': 6}
        plan = planner.build_plan(stale, goals=document)
        self.assertEqual(plan['goals']['rankingSource'], 'baseline_fallback')
        # No goal hits at all here, so the deterministic order is baseline.
        self.assertEqual([row['issue'] for row in plan['goals']['ranking']],
                         [1, 2, 3])

    def test_baseline_fallback_marker_without_annotation_keeps_class_order(self):
        snap = snapshot(issues=[issue(1), issue(2, labels=['agent-ready', 'p0']),
                                issue(3, labels=['agent-ready', 'backend'])])
        snap['goalRank'] = {'status': 'failed', 'source': 'baseline_fallback',
                            'goalsVersion': 7, 'reason': 'UNKNOWN: timeout',
                            'calls': 1, 'cached': 0}
        document = goals_doc(goal('g-backend', priority='P0',
                                  labels=['backend']))
        plan = planner.build_plan(snap, goals=document)
        section = plan['goals']
        self.assertEqual(section['rankingSource'], 'baseline_fallback')
        # The deterministic class ordering still applies; only the source
        # label records that the agent order was unavailable.
        self.assertEqual([row['issue'] for row in section['ranking']], [3, 2, 1])
        self.assertIsNone(ranking_row(plan, 3)['rankReason'])
        # AE-G4: the degradation reason travels with the section so the UI can
        # name why the agent order was unavailable.
        self.assertEqual(section['rankingReason'], 'UNKNOWN: timeout')

    def test_agent_match_carries_judgement_version_attribution(self):
        snap = snapshot(issues=[
            issue(1),
            issue(2, goalJudgement={'goalId': 'g-real', 'reason': 'serves it',
                                    'judgedAt': NOW, 'goalsVersion': 7}),
            issue(3, goalJudgement={'goalId': 'g-legacy', 'reason': 'old verdict',
                                    'judgedAt': NOW}),
        ])
        document = goals_doc(goal('g-real', title='Real', labels=[]),
                             goal('g-legacy', title='Legacy', labels=[]))
        plan = planner.build_plan(snap, goals=document)
        stamped = ranking_row(plan, 2)['matchedGoals'][0]
        self.assertEqual(stamped['via'], ['agent:serves it'])
        self.assertEqual(stamped['judgementVersion'], 7)
        # A legacy annotation without goalsVersion still matches but is
        # attributed as unversioned, never implied current.
        legacy = ranking_row(plan, 3)['matchedGoals'][0]
        self.assertEqual(legacy['judgementVersion'], None)
        # Label-only matches carry no judgement attribution key at all.
        labelled = snapshot(issues=[issue(1, labels=['agent-ready', 'backend']),
                                    issue(2)])
        plan = planner.build_plan(labelled, goals=goals_doc(
            goal('g-backend', priority='P0', labels=['backend'])))
        self.assertNotIn('judgementVersion',
                         ranking_row(plan, 1)['matchedGoals'][0])

    def test_judge_task_tier_normalizes_and_reaches_plan(self):
        # #528: the judge's optional taskTier/tierReason survive snapshot
        # normalization; the dispatch-tier decision reaches plan.taskTier.
        snap = snapshot(
            issues=[issue(1, goalJudgement={
                'goalId': 'g-real', 'reason': 'serves it',
                'taskTier': 'light', 'tierReason': 'single-file fix',
                'judgedAt': NOW, 'goalsVersion': 7})],
            dispatchTier={'tier': 'light', 'source': 'judge',
                          'reason': 'no_tier_label; judge: single-file fix',
                          'inputDigest': 'x', 'labelTiers': []})
        normalized = planner.normalize_snapshot(snap)
        self.assertEqual(normalized['issues'][0]['goalJudgement']['taskTier'],
                         'light')
        self.assertEqual(normalized['issues'][0]['goalJudgement']['tierReason'],
                         'single-file fix')
        self.assertEqual(normalized['dispatchTier']['source'], 'judge')
        plan = planner.build_plan(snap)
        self.assertEqual(plan['taskTier'], {
            'tier': 'light', 'source': 'judge',
            'reason': 'no_tier_label; judge: single-file fix'})

    def test_judge_task_tier_is_structural_only(self):
        # Normalization keeps the raw string; task_tier.resolve_dispatch
        # whitelists it, so an unknown tier degrades to default there.
        snap = snapshot(issues=[issue(1, goalJudgement={
            'goalId': None, 'reason': 'x', 'taskTier': 'enormous',
            'judgedAt': NOW, 'goalsVersion': 7})])
        normalized = planner.normalize_snapshot(snap)
        self.assertEqual(normalized['issues'][0]['goalJudgement']['taskTier'],
                         'enormous')
        snap['issues'][0]['goalJudgement']['taskTier'] = 3
        with self.assertRaises(planner.PlanError):
            planner.normalize_snapshot(snap)

    def authoritative_doc(self, entries):
        return goals.normalize_document({
            'version': 7, 'at': NOW, 'updatedBy': 'test',
            'authoritative': True, 'goals': entries})

    def ranked_snapshot(self, order=(3, 1, 2), source='agent', goals_version=7):
        snap = snapshot(issues=[issue(1), issue(2), issue(3)])
        snap['goalRanking'] = [{'issue': number, 'reason': 'agent pick %d' % number}
                               for number in order]
        snap['goalRank'] = {'status': 'ok', 'source': source,
                            'goalsVersion': goals_version}
        return snap

    def test_authoritative_agent_ranking_selects_the_recommended_issue(self):
        document = self.authoritative_doc(
            [goal('g-all', priority='P0', labels=['agent-ready'])])
        plan = planner.build_plan(self.ranked_snapshot(), goals=document)
        recommended = plan['recommended']
        self.assertEqual(recommended['issue'], 3)
        self.assertEqual(recommended['reason'], 'goal_ranking_agent')
        self.assertEqual(recommended['goal']['authoritative'], True)
        self.assertEqual(recommended['goal']['rankingSource'], 'agent')
        self.assertEqual(recommended['goal']['rankReason'], 'agent pick 3')
        # The un-picked eligible rows report the agent-rank reason.
        by_issue = {row['issue']: row for row in plan['items']}
        for number in (1, 2):
            self.assertEqual(by_issue[number]['reasons'],
                             [{'code': 'not_selected',
                               'detail': 'lower_agent_goal_rank'}])
        # Observe mode on the same inputs keeps the rule baseline.
        observe = dict(document, authoritative=False)
        baseline = planner.build_plan(self.ranked_snapshot(), goals=observe)
        self.assertEqual(baseline['recommended']['issue'], 1)
        self.assertEqual(baseline['recommended']['reason'],
                         'highest_priority_fifo_with_admitted_agent')
        self.assertEqual(baseline['recommended']['goal']['authoritative'], False)

    def test_authoritative_fallbacks_keep_the_rule_baseline(self):
        document = self.authoritative_doc(
            [goal('g-all', labels=['agent-ready'])])
        # A failed rank attempt reports baseline_fallback and keeps FIFO.
        failed = snapshot(issues=[issue(1), issue(2), issue(3)])
        failed['goalRank'] = {'status': 'failed', 'source': 'baseline_fallback',
                              'goalsVersion': 7, 'reason': 'UNKNOWN: timeout'}
        plan = planner.build_plan(failed, goals=document)
        self.assertEqual(plan['recommended']['issue'], 1)
        self.assertEqual(plan['recommended']['reason'],
                         'goal_ranking_baseline_fallback')
        self.assertEqual(plan['goals']['rankingSource'], 'baseline_fallback')
        self.assertEqual(plan['recommended']['goal']['rankingSource'],
                         'baseline_fallback')
        # A goalsVersion mismatch makes the stored order stale: same fallback.
        stale = self.ranked_snapshot(goals_version=6)
        plan = planner.build_plan(stale, goals=document)
        self.assertEqual(plan['recommended']['issue'], 1)
        self.assertEqual(plan['recommended']['reason'],
                         'goal_ranking_baseline_fallback')
        # No annotation at all is the plain baseline reason.
        plain = snapshot(issues=[issue(1), issue(2), issue(3)])
        plan = planner.build_plan(plain, goals=document)
        self.assertEqual(plan['recommended']['issue'], 1)
        self.assertEqual(plan['recommended']['reason'],
                         'highest_priority_fifo_with_admitted_agent')
        self.assertEqual(plan['recommended']['goal']['rankingSource'], 'baseline')

    def test_authoritative_partial_agent_order_ranks_eligible_tail(self):
        document = self.authoritative_doc(
            [goal('g-all', labels=['agent-ready'])])
        snap = self.ranked_snapshot(order=(3,))
        plan = planner.build_plan(snap, goals=document)
        self.assertEqual(plan['recommended']['issue'], 3)
        self.assertEqual(plan['goals']['rankingSource'], 'agent')

    def test_snapshot_without_rank_fields_reports_baseline(self):
        snap = snapshot(issues=[issue(1), issue(2, labels=['agent-ready', 'backend'])])
        plan = planner.build_plan(snap, goals=goals_doc(
            goal('g-backend', priority='P0', labels=['backend'])))
        self.assertEqual(plan['goals']['rankingSource'], 'baseline')
        self.assertEqual(ranking_row(plan, 2)['goalRank'], 1)
        # Malformed annotations are refused at normalization, not ignored.
        with self.assertRaises(planner.PlanError):
            planner.build_plan(snapshot(
                issues=[issue(1)],
                goalRanking=[{'issue': 1, 'reason': 'x'},
                             {'issue': 1, 'reason': 'dup'}]))

    def test_snapshot_cli_replays_goals_file(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            snap_path = root / 'snapshot.json'
            snap_path.write_text(json.dumps(snapshot(issues=[
                issue(1), issue(2, labels=['agent-ready', 'priority'])])))
            goals_path = root / 'goals.json'
            goals_path.write_text(json.dumps({'goals': [
                goal('g2', priority='P0', labels=['priority'])]}))
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(planner.main([
                    '--snapshot', str(snap_path),
                    '--goals-file', str(goals_path)]), 0)
            plan = json.loads(out.getvalue())
            self.assertEqual(plan['goals']['status'], 'active')
            self.assertEqual(ranking_row(plan, 2)['goalRank'], 1)
            self.assertEqual(plan['recommended']['issue'], 1)

    def test_snapshot_cli_replays_embedded_goals_document(self):
        snap = snapshot(
            issues=[issue(1), issue(2)],
            goalRanking=[{'issue': 2, 'reason': 'pick 2'},
                         {'issue': 1, 'reason': 'pick 1'}],
            goalRank={'status': 'ok', 'source': 'agent', 'goalsVersion': 7})
        snap['goalsDocument'] = goals.normalize_document({
            'version': 7, 'at': NOW, 'updatedBy': 'test',
            'authoritative': True,
            'goals': [goal('g1', priority='P0', labels=['agent-ready'])]})
        snap['goalsError'] = None
        with tempfile.TemporaryDirectory() as folder:
            snap_path = Path(folder) / 'snapshot.json'
            snap_path.write_text(json.dumps(snap))
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(planner.main(['--snapshot', str(snap_path)]), 0)
        plan = json.loads(out.getvalue())
        self.assertEqual(plan['recommended']['issue'], 2)
        self.assertEqual(plan['recommended']['reason'], 'goal_ranking_agent')

    def test_skill_entry_rejects_a_bad_goals_file(self):
        sys.path.insert(0, str(SCRIPTS))
        try:
            spec = importlib.util.spec_from_file_location('auto_evolve_plan_entry',
                                                          SCRIPTS / 'plan.py')
            entry = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(entry)
        finally:
            sys.path.remove(str(SCRIPTS))
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            snap_path = root / 'snapshot.json'
            snap_path.write_text(json.dumps(snapshot()))
            bad_path = root / 'bad.json'
            bad_path.write_text(json.dumps({'goals': [{'id': 'g'}]}))
            err = io.StringIO()
            with redirect_stderr(err):
                self.assertEqual(entry.main([
                    '--snapshot', str(snap_path), '--goals-file', str(bad_path)]), 1)
            self.assertIn('goals_file_invalid', err.getvalue())


class GoalsComparisonReadTests(LifecycleCase):
    def test_read_latest_comparison_uses_newest_snapshot(self):
        goals.save(self.root, [goal('g1', labels=['priority'])],
                   at=NOW, repo='id:repo-test')
        old = self.root / 'snapshot-aaa.json'
        new = self.root / 'snapshot-bbb.json'
        old.write_text(json.dumps({'snapshot': snapshot(issues=[issue(1)])}))
        new.write_text(json.dumps({'snapshot': snapshot(issues=[
            issue(1), issue(2, labels=['agent-ready', 'priority'])]),
            'plan': {'status': 'ready'}}))
        comparison = goals.read_latest_comparison(self.root)
        self.assertEqual(comparison['snapshotPath'], 'snapshot-bbb.json')
        self.assertEqual(comparison['status'], 'active')
        self.assertEqual(comparison['version'], 1)
        self.assertEqual(ranking_row({'goals': comparison}, 2)['goalRank'], 1)

    def test_read_latest_comparison_without_snapshot_is_none(self):
        self.assertIsNone(goals.read_latest_comparison(self.root))


class GoalsVersionStatsTests(LifecycleCase):
    """Stats count really executed attempts; unknown stays unknown."""

    T0 = NOW
    _issue = 100

    def _reserve(self, attempt, issue_number):
        # Distinct issues keep each attempt on its own task so claims never
        # collide; the fixture's default would share one task.
        request = ledger_params(attempt, issue_number)
        ref = lifecycle.attempt_ref(request)
        lifecycle.reserve(self.root, ref, lifecycle.task_record(request), {
            'origin': 'auto_refill', 'runtimeId': 'runtime-test',
            'recommendation': {'candidateId': 'pi:default', 'agent': 'pi',
                               'profile': 'default', 'modelId': 'model',
                               'poolId': 'pool'},
            'explicitCandidate': False,
            'quotaOpening': quota_snapshot(window()),
            'retryAuthorized': False})
        return ref

    def _next_issue(self):
        self._issue += 1
        return self._issue

    def _running(self, attempt, start):
        ref = self._reserve(attempt, self._next_issue())
        lifecycle.starting(self.root, ref, at=start)
        lifecycle.record_delivery(self.root, ref, {
            'verdict': 'development_started', 'evidence': {'reason': 'turn'}})
        lifecycle.record_identity(self.root, ref, {
            'ok': True, 'result': {'status': 'verified', 'poolId': 'pool'}})
        return ref

    def _accepted(self, attempt='attempt-1', start=None, end=None):
        start = self.T0 if start is None else start
        end = start + 60_000 if end is None else end
        ref = self._running(attempt, start)
        lifecycle.transition(self.root, ref, 'Validating', reason='dev_done',
                             evidence={'changeSha': SHA,
                                       'developmentCompleted': True},
                             at=start + 10_000)
        lifecycle.transition(self.root, ref, 'ReadyForReview', reason='verified',
                             evidence={'verificationPassed': True,
                                       'changeSha': SHA, 'verificationSha': SHA},
                             at=start + 20_000)
        lifecycle.transition(self.root, ref, 'Accepted', reason='reviewed',
                             evidence={'verdict': 'accepted',
                                       'reviewedHeadSha': SHA,
                                       'changeSha': SHA,
                                       'verificationPassed': True},
                             at=end)
        return ref

    def _failed(self, attempt='attempt-1', start=None):
        start = self.T0 if start is None else start
        ref = self._running(attempt, start)
        lifecycle.transition(self.root, ref, 'Failed', reason='development_failed',
                             at=start + 30_000)
        return ref

    def test_unexecuted_and_unknown_fields_are_not_counted(self):
        # Reserved but never started: no launch was sent, so it is excluded.
        self._reserve('attempt-held', self._next_issue())
        # Started but still running: in flight, duration and interventions unknown.
        ref = self._running('attempt-live', self.T0)

        stats = goals.version_stats(self.root)
        self.assertFalse(stats['configured'])
        self.assertEqual(len(stats['stats']), 1)
        row = stats['stats'][0]
        self.assertIsNone(row['version'])
        self.assertEqual(row['label'], 'pre-goals')
        self.assertEqual(row['sampleSize'], 1)
        self.assertEqual(row['inProgress'], 1)
        self.assertEqual(row['completed'], 0)
        self.assertIsNone(row['completionRate'])
        self.assertIsNone(row['avgDurationMs'])
        self.assertEqual(row['durationUnknown'], 1)
        self.assertIsNone(row['interventionRate'])
        self.assertEqual(row['interventionUnknown'], 1)
        self.assertEqual(len(row['tasks']), 1)
        self.assertEqual(row['tasks'][0]['attemptId'], 'attempt-live')

    def test_per_version_completion_duration_and_interventions(self):
        goals.save(self.root, [goal('g1', keywords=['x'])],
                   at=self.T0 - 1000, repo='id:repo-test')
        goals.save(self.root, [goal('g2', keywords=['y'])],
                   at=self.T0 + 120_000)

        # v1 window: one accepted (60s), one failed (30s).
        self._accepted('attempt-a', start=self.T0)
        self._failed('attempt-b', start=self.T0 + 1_000)
        # After v2: one accepted with a recorded intervention.
        ref = self._accepted('attempt-c', start=self.T0 + 200_000,
                             end=self.T0 + 260_000)
        lifecycle.record_intervention(self.root, ref, {
            'kind': 'manual', 'durationSeconds': 5, 'source': 'recorded'})
        # Before the first version: attributed to the pre-goals bucket.
        self._accepted('attempt-old', start=self.T0 - 50_000,
                       end=self.T0 - 40_000)

        stats = goals.version_stats(self.root)
        self.assertTrue(stats['configured'])
        self.assertEqual([item['version'] for item in stats['versions']], [1, 2])
        by_version = {row['version']: row for row in stats['stats']}

        v1 = by_version[1]
        self.assertEqual(v1['sampleSize'], 2)
        self.assertEqual(v1['completed'], 1)
        self.assertEqual(v1['failed'], 1)
        self.assertEqual(v1['completionRate'], 0.5)
        self.assertEqual(v1['avgDurationMs'], 45_000)
        self.assertEqual(v1['durationUnknown'], 0)
        self.assertIsNone(v1['interventionRate'])  # no intervention records
        self.assertEqual(v1['interventionUnknown'], 2)

        v2 = by_version[2]
        self.assertEqual(v2['sampleSize'], 1)
        self.assertEqual(v2['completed'], 1)
        self.assertEqual(v2['completionRate'], 1.0)
        self.assertEqual(v2['avgDurationMs'], 60_000)
        self.assertEqual(v2['interventionRate'], 1.0)
        self.assertEqual(v2['interventionUnknown'], 0)

        pre = by_version[None]
        self.assertEqual(pre['sampleSize'], 1)
        self.assertEqual(pre['completed'], 1)
        self.assertEqual(pre['label'], 'pre-goals')

    def _scheduler_goal_rows(self, rows):
        """Scheduler-store request rows carrying each attempt's recorded goal."""
        import auto_evolve_scheduler as scheduler
        identity = {'provider': 'github', 'host': 'github.com',
                    'owner': 'example', 'repo': 'project'}
        store = scheduler.open_store(self.root, clock=lambda: self.T0)
        store.authorize(repo='id:repo-test', runtime_id='rt', max_starts=5,
                        deadline_at=self.T0 + 3_600_000,
                        provider_identity=identity)
        for attempt, issue_number, goal in rows:
            request = {'repo': 'id:repo-test', 'providerIdentity': identity,
                       'runtimeId': 'rt', 'issue': issue_number, 'poolId': 'pool',
                       'attemptId': attempt, 'goal': goal}
            store.reserve(attempt_id=attempt, request=request, issue=issue_number,
                          task_key=scheduler.task_key_for('id:repo-test', identity,
                                                          issue_number),
                          pool_id='pool', at=self.T0 + 200_000)
            store.abort_reservation(attempt, reason='never_started',
                                    proof='launch_not_sent:test',
                                    at=self.T0 + 200_000)

    def test_recorded_goal_wins_and_fallback_marker_is_not_re_attributed(self):
        goals.save(self.root, [goal('g1', keywords=['x'])],
                   at=self.T0 - 1000, repo='id:repo-test')
        goals.save(self.root, [goal('g2', keywords=['y'])],
                   at=self.T0 + 120_000)
        self._scheduler_goal_rows([
            # Launched inside the v2 window but the config had failed: the
            # explicit fallback marker must stay unattributed, never be
            # re-guessed to v2 through version_at.
            ('attempt-fallback', 900,
             {'version': None, 'fallback': 'goals_invalid',
              'authoritative': False}),
            # The recorded version wins over the version active at start.
            ('attempt-v1', 901,
             {'version': 1, 'matched': False, 'authoritative': False,
              'rankingSource': 'baseline'}),
        ])
        self._accepted('attempt-fallback', start=self.T0 + 210_000)
        self._accepted('attempt-v1', start=self.T0 + 220_000)

        stats = goals.version_stats(self.root)
        by_version = {row['version']: row for row in stats['stats']}
        self.assertEqual(by_version[None]['sampleSize'], 1)
        self.assertEqual(by_version[None]['tasks'][0]['attemptId'],
                         'attempt-fallback')
        self.assertEqual(by_version[1]['sampleSize'], 1)
        self.assertEqual(by_version[1]['tasks'][0]['attemptId'], 'attempt-v1')
        self.assertNotIn(2, by_version)


if __name__ == '__main__':
    unittest.main()
