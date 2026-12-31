"""Unit tests for Phase 1 Goals Auto-Evolution backend (issue #769)."""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import auto_evolve_goal_judge as goal_judge
import auto_evolve_goals as goals_module
import auto_evolve_goals_planner as goals_planner
import auto_evolve_issue_registry as issue_registry
import auto_evolve_lifecycle as lifecycle
import auto_evolve_problem_pool as problem_pool
from auto_evolve_fixture import (LifecycleCase, params as ledger_params,
                                 snapshot as quota_snapshot, window)
from auto_evolve_plan_fixture import NOW, issue, snapshot


REPO = 'id:repo-test'
SHA = 'a' * 40


def _goal(goal_id, *, priority='P0', labels=(), keywords=(), deferred=False,
          reason=None, title=None):
    entry = {
        'id': goal_id,
        'title': title or goal_id,
        'priority': priority,
        'match': {'labels': list(labels), 'keywords': list(keywords)},
    }
    if deferred:
        entry['deferred'] = True
        entry['reason'] = reason or 'paused'
    return entry


def _write_snapshot(root, snap_doc, name='snapshot-001.json'):
    (Path(root) / name).write_text(json.dumps(snap_doc), encoding='utf-8')


def _completed_attempt(case, issue_num, *, attempt_id='att-done-1',
                       state='Accepted', start=NOW + 100):
    request = ledger_params(attempt_id, issue_num)
    ref = lifecycle.attempt_ref(request)
    lifecycle.reserve(case.root, ref, lifecycle.task_record(request), {
        'origin': 'auto_refill', 'runtimeId': 'runtime-test',
        'recommendation': {'candidateId': 'pi:default', 'agent': 'pi',
                           'profile': 'default', 'modelId': 'model',
                           'poolId': 'pool'},
        'explicitCandidate': False,
        'quotaOpening': quota_snapshot(window()),
        'retryAuthorized': False,
    })
    lifecycle.starting(case.root, ref, at=start)
    lifecycle.record_delivery(case.root, ref, {
        'verdict': 'development_started', 'evidence': {'reason': 'turn'}})
    lifecycle.record_identity(case.root, ref, {
        'ok': True, 'result': {'status': 'verified', 'poolId': 'pool'}})
    lifecycle.transition(case.root, ref, 'Validating', reason='dev_done',
                         evidence={'changeSha': SHA, 'developmentCompleted': True},
                         at=start + 1000)
    lifecycle.transition(case.root, ref, 'ReadyForReview', reason='verified',
                         evidence={'verificationPassed': True,
                                   'changeSha': SHA, 'verificationSha': SHA},
                         at=start + 2000)
    if state == 'Accepted':
        lifecycle.transition(case.root, ref, 'Accepted', reason='reviewed',
                             evidence={'verdict': 'accepted',
                                       'reviewedHeadSha': SHA,
                                       'changeSha': SHA,
                                       'verificationPassed': True},
                             at=start + 3000)
    return ref


class DirectionAndDocReaderTests(LifecycleCase):
    def test_save_direction_does_not_bump_goals_version_or_clear_judge_cache(self):
        saved = goals_module.save(self.root, [_goal('g1', labels=['core'])],
                                  at=NOW, repo=REPO)
        cache_file = goal_judge.cache_path(self.root)
        cache_payload = {'k1': {'goalId': 'g1', 'reason': 'hit',
                                'goalsVersion': saved['version'],
                                'repo': REPO, 'judgedAt': NOW}}
        goal_judge.save_cache(self.root, cache_payload)
        before_cache = cache_file.read_text(encoding='utf-8')

        direction = goals_planner.save_direction(
            self.root, doc_paths=['README.md#roadmap'],
            summary='Focus on reliability', repo=REPO, at=NOW + 5000)
        self.assertEqual(direction['docPaths'], ['README.md#roadmap'])
        self.assertEqual(direction['summary'], 'Focus on reliability')
        self.assertEqual(goals_module.current(self.root)['version'], 1)
        self.assertEqual(len(goals_module.versions(self.root)), 1)
        self.assertEqual(cache_file.read_text(encoding='utf-8'), before_cache)

    def test_doc_reader_anchor_extract_fallback_symlink_and_escape(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo_root = Path(tmp) / 'repo'
            outside = Path(tmp) / 'outside.md'
            repo_root.mkdir()
            outside.write_text('# Secret\noutside content\n', encoding='utf-8')

            readme = repo_root / 'README.md'
            readme.write_text(
                '# Project\nIntro line\n\n'
                '## Roadmap\nItem A\n### Phase 1\nDetail 1\n\n'
                '## Appendix\nTail info\n',
                encoding='utf-8',
            )
            # 1. Exact #anchor extraction stops at next same-level heading.
            hit = goals_planner.read_direction_doc(repo_root, 'README.md#roadmap')
            self.assertTrue(hit['anchorMatched'])
            self.assertIsNone(hit['warning'])
            self.assertIn('## Roadmap', hit['content'])
            self.assertIn('### Phase 1', hit['content'])
            self.assertNotIn('## Appendix', hit['content'])

            # 2. Missing #anchor degrades to file head with warning.
            miss = goals_planner.read_direction_doc(repo_root, 'README.md#nonexistent')
            self.assertFalse(miss['anchorMatched'])
            self.assertIn('nonexistent', miss['warning'])
            self.assertIn('# Project', miss['content'])

            # 3. Repo-root traversal and absolute path rejected.
            with self.assertRaisesRegex(goals_planner.GoalsPlannerError,
                                        'doc_path_outside_repo'):
                goals_planner.read_direction_doc(repo_root, '../outside.md#secret')
            with self.assertRaisesRegex(goals_planner.GoalsPlannerError,
                                        'doc_path_outside_repo'):
                goals_planner.read_direction_doc(repo_root, str(outside))

            # 4. Symlink on final file rejected.
            sym_file = repo_root / 'linked.md'
            os.symlink(outside, sym_file)
            with self.assertRaisesRegex(goals_planner.GoalsPlannerError,
                                        'doc_symlink_refused'):
                goals_planner.read_direction_doc(repo_root, 'linked.md#secret')

            # 5. Symlink on parent directory component rejected.
            outside_dir = Path(tmp) / 'ext_docs'
            outside_dir.mkdir()
            (outside_dir / 'guide.md').write_text('# Guide\n', encoding='utf-8')
            os.symlink(outside_dir, repo_root / 'docs_link')
            with self.assertRaisesRegex(goals_planner.GoalsPlannerError,
                                        'doc_symlink_refused'):
                goals_planner.read_direction_doc(repo_root, 'docs_link/guide.md')


class TriggerTests(LifecycleCase):
    def setUp(self):
        super().setUp()
        goals_module.save(self.root, [_goal('g-core', priority='P0', labels=['core'])],
                          at=NOW, repo=REPO)

    def test_cold_start_does_not_trigger_core_depleted(self):
        snap = snapshot(issues=[
            issue(10, labels=['agent-ready', 'other'],
                  goalJudgement={'goalId': None, 'reason': 'unrelated', 'goalsVersion': 1}),
        ])
        _write_snapshot(self.root, snap)
        res = goals_planner.evaluate_trigger(self.root, repo=REPO)
        self.assertFalse(res['shouldTrigger'])
        self.assertEqual(res['completedForVersion'], 0)

    def test_core_depleted_triggers_after_completed_and_zero_core_work(self):
        _completed_attempt(self, 1, state='Accepted')
        snap = snapshot(issues=[
            issue(10, labels=['agent-ready', 'other'],
                  goalJudgement={'goalId': None, 'reason': 'unrelated', 'goalsVersion': 1}),
        ])
        _write_snapshot(self.root, snap)
        res = goals_planner.evaluate_trigger(self.root, repo=REPO)
        self.assertTrue(res['shouldTrigger'])
        self.assertIn('core_goals_depleted', res['triggers'])

    def test_inflight_ready_for_review_and_waiting_dependency_block_trigger(self):
        _completed_attempt(self, 1, state='Accepted')
        # Case A: ReadyForReview P0 task blocks core_goals_depleted.
        _completed_attempt(self, 2, attempt_id='att-rev', state='ReadyForReview')
        snap_rev = snapshot(issues=[
            issue(2, labels=['core']),
            issue(10, labels=['agent-ready', 'other']),
        ])
        _write_snapshot(self.root, snap_rev)
        res_rev = goals_planner.evaluate_trigger(self.root, repo=REPO)
        self.assertFalse(res_rev['shouldTrigger'])
        self.assertGreaterEqual(res_rev['coreCounts']['inflight'], 1)

    def test_waiting_dependency_open_with_core_blocker_or_label_blocks_trigger(self):
        _completed_attempt(self, 1, state='Accepted')
        # Waiting issue #20 has exact P0 label 'core' and open dependency #99.
        snap_label = snapshot(issues=[
            issue(99, labels=['agent-ready', 'infra']),
            issue(20, labels=['agent-ready', 'core'], dependencies=[99]),
        ])
        _write_snapshot(self.root, snap_label)
        res_label = goals_planner.evaluate_trigger(self.root, repo=REPO)
        self.assertFalse(res_label['shouldTrigger'])
        self.assertEqual(res_label['coreCounts']['waitingDependencyOpen'], 1)

        # Waiting issue #21 has no core label, but blocker #50 is judged P0 in cache.
        blocker = issue(50, labels=['infra', 'blocked'])
        goal_judge.save_cache(self.root, {
            goal_judge.content_key(blocker): {
                'goalId': 'g-core', 'reason': 'core blocker',
                'goalsVersion': 1, 'repo': REPO, 'judgedAt': NOW,
            },
        })
        snap_dep = snapshot(issues=[
            blocker,
            issue(21, labels=['agent-ready', 'misc'], dependencies=[50]),
        ])
        _write_snapshot(self.root, snap_dep)
        res_dep = goals_planner.evaluate_trigger(self.root, repo=REPO)
        self.assertFalse(res_dep['shouldTrigger'])
        self.assertGreaterEqual(res_dep['coreCounts']['waitingDependencyOpen'], 1)

    def test_unmatched_theme_excludes_skipped_unknown_stale_and_label_matched(self):
        snap = snapshot(issues=[
            issue(11, labels=['agent-ready', 'misc'],
                  goalJudgement={'goalId': None, 'reason': 'no match', 'goalsVersion': 1}),
            issue(12, labels=['agent-ready', 'misc'],
                  goalJudgement={'goalId': None, 'reason': 'no match', 'goalsVersion': 1}),
            # Skipped by judge budget: must NOT count.
            issue(13, labels=['agent-ready', 'misc'],
                  goalJudgement={'goalId': None, 'reason': 'no match', 'goalsVersion': 1}),
            # UNKNOWN reason: must NOT count.
            issue(14, labels=['agent-ready', 'misc'],
                  goalJudgement={'goalId': None, 'reason': 'UNKNOWN: timeout', 'goalsVersion': 1}),
            # Stale version: must NOT count.
            issue(15, labels=['agent-ready', 'misc'],
                  goalJudgement={'goalId': None, 'reason': 'old', 'goalsVersion': 99}),
            # Exact label hit on g-core: must NOT count as unmatched.
            issue(16, labels=['agent-ready', 'core'],
                  goalJudgement={'goalId': None, 'reason': 'label hit', 'goalsVersion': 1}),
        ])
        snap['goalJudge'] = {'skippedItems': [{'issue': 13, 'reason': 'max_issues'}]}
        _write_snapshot(self.root, snap)
        res = goals_planner.evaluate_trigger(self.root, repo=REPO, min_unmatched=3)
        self.assertFalse(res['shouldTrigger'])
        self.assertEqual(res['unmatchedIssues'], [11, 12])

        # Add a 3rd valid unmatched issue -> triggers!
        snap['issues'].append(
            issue(17, labels=['agent-ready', 'misc'],
                  goalJudgement={'goalId': None, 'reason': 'new theme', 'goalsVersion': 1}))
        _write_snapshot(self.root, snap)
        res2 = goals_planner.evaluate_trigger(self.root, repo=REPO, min_unmatched=3)
        self.assertTrue(res2['shouldTrigger'])
        self.assertEqual(res2['triggers'], ['unmatched_theme_cluster'])
        self.assertEqual(res2['unmatchedIssues'], [11, 12, 17])

        # Record suppression for [11, 12, 17] -> suppressed until new issue or direction update.
        goals_planner.record_suppression(
            self.root, repo=REPO, goals_version=1,
            unmatched_issues=[11, 12, 17], reason='dismissed', at=NOW + 100)
        res3 = goals_planner.evaluate_trigger(self.root, repo=REPO, min_unmatched=3)
        self.assertFalse(res3['shouldTrigger'])
        self.assertTrue(res3['suppressed']['unmatchedTheme'])

        # Adding issue #18 breaks suppression!
        snap['issues'].append(
            issue(18, labels=['agent-ready', 'misc'],
                  goalJudgement={'goalId': None, 'reason': 'new theme 4', 'goalsVersion': 1}))
        _write_snapshot(self.root, snap)
        res4 = goals_planner.evaluate_trigger(self.root, repo=REPO, min_unmatched=3)
        self.assertTrue(res4['shouldTrigger'])


class ValidationAndImpactTests(LifecycleCase):
    def setUp(self):
        super().setUp()
        # v1 has g-old (which will be archived in v2).
        goals_module.save(self.root, [
            _goal('g-old', priority='P1', labels=['legacy']),
            _goal('g-core', priority='P0', labels=['core']),
        ], at=NOW, repo=REPO)
        # v2 keeps only g-core (so g-old is historically archived).
        self.v2 = goals_module.save(self.root, [
            _goal('g-core', priority='P0', labels=['core']),
        ], at=NOW + 1000, repo=REPO)
        self.all_versions = goals_module.versions(self.root)

    def _valid_raw(self):
        return {
            'summary': 'Add observability goal alongside g-core',
            'draftGoals': [
                _goal('g-core', priority='P0', labels=['core']),
                _goal('g-obs', priority='P1', labels=['ops']),
            ],
            'changes': {
                'keep': [{'id': 'g-core', 'reason': 'still active'}],
                'update': [],
                'defer': [],
                'add': [{'id': 'g-obs', 'reason': 'new cluster',
                         'evidenceIssues': [101], 'evidencePoolIds': ['pool-1']}],
                'archive': [],
            },
            'evidenceIssues': [101],
            'evidencePoolIds': ['pool-1'],
            'proposedMatches': [
                {'issue': 101, 'goalId': 'g-obs', 'reason': 'adds metrics'},
            ],
        }

    def _validate(self, raw):
        return goals_planner.validate_proposal_output(
            raw,
            current_doc=self.v2,
            all_versions=self.all_versions,
            eligible_numbers={100, 101, 102},
            allowed_labels={'core', 'ops', 'bug'},
            allowed_evidence_issues={100, 101, 102},
            allowed_evidence_pools={'pool-1'},
        )

    def test_valid_proposal_passes_hard_validation(self):
        validated = self._validate(self._valid_raw())
        self.assertEqual(len(validated['draftGoals']), 2)
        self.assertEqual(validated['proposedMatches'][0]['goalId'], 'g-obs')

    def test_rejects_too_many_active_goals(self):
        raw = self._valid_raw()
        for idx in range(5):
            gid = 'g-extra-%d' % idx
            raw['draftGoals'].append(_goal(gid, priority='P2', labels=['ops']))
            raw['changes']['add'].append({'id': gid, 'reason': 'extra'})
        with self.assertRaisesRegex(goals_planner.GoalsPlannerError,
                                    'too_many_active_goals'):
            self._validate(raw)

    def test_rejects_nonempty_keywords(self):
        raw = self._valid_raw()
        raw['draftGoals'][1]['match']['keywords'] = ['metrics']
        with self.assertRaisesRegex(goals_planner.GoalsPlannerError,
                                    'goal_keywords_forbidden'):
            self._validate(raw)

    def test_rejects_fabricated_label(self):
        raw = self._valid_raw()
        raw['draftGoals'][1]['match']['labels'] = ['nonexistent-label']
        with self.assertRaisesRegex(goals_planner.GoalsPlannerError,
                                    'goal_label_not_in_whitelist'):
            self._validate(raw)

    def test_rejects_goal_id_rename_and_archived_id_reuse(self):
        # Tampering with kept goal.id
        raw = self._valid_raw()
        raw['draftGoals'][0]['id'] = 'g-core-renamed'
        with self.assertRaisesRegex(goals_planner.GoalsPlannerError,
                                    'goal_id_missing_in_draft'):
            self._validate(raw)

        # Reusing archived historical goal.id in add
        raw2 = self._valid_raw()
        raw2['draftGoals'][1]['id'] = 'g-old'
        raw2['changes']['add'][0]['id'] = 'g-old'
        raw2['proposedMatches'][0]['goalId'] = 'g-old'
        with self.assertRaisesRegex(goals_planner.GoalsPlannerError,
                                    'goal_id_reused_archived'):
            self._validate(raw2)

    def test_rejects_fabricated_evidence_and_proposed_match(self):
        raw = self._valid_raw()
        raw['changes']['add'][0]['evidenceIssues'] = [9999]
        with self.assertRaisesRegex(goals_planner.GoalsPlannerError,
                                    'evidence_issue_not_in_snapshot'):
            self._validate(raw)

        raw2 = self._valid_raw()
        raw2['evidencePoolIds'] = ['fake-pool']
        with self.assertRaisesRegex(goals_planner.GoalsPlannerError,
                                    'evidence_pool_not_in_snapshot'):
            self._validate(raw2)

        raw3 = self._valid_raw()
        raw3['proposedMatches'] = [{'issue': 888, 'goalId': 'g-obs', 'reason': 'x'}]
        with self.assertRaisesRegex(goals_planner.GoalsPlannerError,
                                    'proposed_match_issue_invalid'):
            self._validate(raw3)

    def test_virtual_expected_impact_and_decide_optimistic_lock_and_rollback(self):
        snap = snapshot(issues=[
            issue(100, labels=['agent-ready', 'bug'], priority='P2',
                  goalJudgement={'goalId': None, 'reason': 'old', 'goalsVersion': 2}),
            issue(101, labels=['agent-ready', 'ops'], priority='P3',
                  goalJudgement={'goalId': None, 'reason': 'old', 'goalsVersion': 2}),
            issue(102, labels=['agent-ready', 'ops'], priority='P3',
                  goalJudgement={'goalId': None, 'reason': 'old', 'goalsVersion': 2}),
        ])
        _write_snapshot(self.root, snap)
        raw_no_pool = self._valid_raw()
        raw_no_pool['evidencePoolIds'] = []
        raw_no_pool['changes']['add'][0]['evidencePoolIds'] = []

        # Draft proposal via injected offline runner.
        result = goals_planner.draft_and_store_proposal(
            self.root, repo=REPO, manual=True,
            agent_runner=lambda _prompt, _inputs: json.dumps(raw_no_pool),
            repo_labels=['core', 'ops', 'bug'], at=NOW + 2000)
        self.assertEqual(result['status'], 'proposed')
        proposal = result['proposal']
        self.assertEqual(proposal['status'], 'pending')
        self.assertEqual(proposal['baseVersion'], 2)
        # Virtual expectedImpact promoted #101 (matched P1 g-obs) ahead of unmatched #100.
        top_items = proposal['expectedImpact']['topItems']
        self.assertEqual(top_items[0]['issue'], 101)
        self.assertEqual(top_items[0]['primaryGoal']['id'], 'g-obs')
        self.assertEqual(proposal['expectedImpact']['previewMode'],
                         'virtual_proposed_matches')

        # Second pending proposal is refused while one is pending.
        trig_blocked = goals_planner.evaluate_trigger(self.root, repo=REPO, manual=True)
        self.assertFalse(trig_blocked['shouldTrigger'])
        self.assertEqual(trig_blocked['reason'], 'pending_proposal_exists')

        # Optimistic lock rejects mismatched baseVersion.
        with self.assertRaisesRegex(goals_planner.GoalsPlannerError,
                                    'goals_version_conflict'):
            goals_planner.decide_proposal(
                self.root, repo=REPO, proposal_id=proposal['id'],
                base_version=1, mode='authoritative', at=NOW + 3000)

        # editedGoals with non-empty keywords is rejected.
        bad_edit = [_goal('g-core', priority='P0', labels=['core'], keywords=['bad'])]
        with self.assertRaisesRegex(goals_planner.GoalsPlannerError,
                                    'goal_keywords_forbidden'):
            goals_planner.decide_proposal(
                self.root, repo=REPO, proposal_id=proposal['id'],
                base_version=2, mode='authoritative', edited_goals=bad_edit,
                at=NOW + 3000)

        # Valid authoritative decision appends v3.
        decided = goals_planner.decide_proposal(
            self.root, repo=REPO, proposal_id=proposal['id'],
            base_version=2, mode='authoritative', at=NOW + 4000)
        self.assertEqual(decided['appliedVersion'], 3)
        self.assertTrue(goals_module.current(self.root)['authoritative'])

        # Rollback to v1 appends v4 with operator:rollback:v1 and suppression fingerprint.
        rolled = goals_planner.rollback_goals(
            self.root, repo=REPO, target_version=1, at=NOW + 5000,
            unmatched_issues=[100, 101, 102])
        self.assertEqual(rolled['record']['version'], 4)
        self.assertEqual(rolled['record']['updatedBy'], 'operator:rollback:v1')
        self.assertEqual(rolled['suppression']['goalsVersion'], 4)
        # Update snapshot judgements to v4 -> still suppressed by rollback fingerprint!
        for item in snap['issues']:
            item['goalJudgement']['goalsVersion'] = 4
        _write_snapshot(self.root, snap)
        post_rb = goals_planner.evaluate_trigger(self.root, repo=REPO, min_unmatched=3)
        self.assertFalse(post_rb['shouldTrigger'])
        self.assertTrue(post_rb['suppressed']['unmatchedTheme'])


class FutureLeadsReadOnlyTests(LifecycleCase):
    def test_problem_pool_filters_observation_only_and_single_task_clusters(self):
        # Absent DBs return empty without creating files.
        self.assertEqual(goals_planner.read_issue_registry_leads(self.root), [])
        self.assertEqual(goals_planner.read_problem_pool_leads(self.root), [])
        self.assertFalse((self.root / issue_registry.STORE_RELATIVE).exists())
        self.assertFalse(problem_pool.pool_path(self.root).exists())

        with problem_pool.open_pool(self.root, writable=True) as pool:
            conn = pool.conn
            # Insert 2 valid rows with 2 distinct tasks for pk-qualified.
            for idx, tk in enumerate(('issue-1', 'issue-2'), start=1):
                conn.execute(
                    """INSERT INTO occurrences(
                        occurrence_id, scope, task_key, attempt_id, detector_id,
                        kind, mechanism, stage, reason, location, problem_key,
                        anchor, source_ref, status, first_seen_at, last_seen_at
                    ) VALUES (?, 'default', ?, 'a1', 'det', 'failure', 'timeout',
                              'delivery', 'socket_timeout', 'loc:1', 'pk-qualified',
                              ?, 'ref', 'valid', ?, ?)""",
                    ('occ-q-%d' % idx, tk, 'anc-q-%d' % idx, NOW, NOW),
                )
            # Insert observation-only (reason=None) with 2 tasks -> MUST be excluded.
            for idx, tk in enumerate(('issue-3', 'issue-4'), start=1):
                conn.execute(
                    """INSERT INTO occurrences(
                        occurrence_id, scope, task_key, attempt_id, detector_id,
                        kind, mechanism, stage, reason, location, problem_key,
                        anchor, source_ref, status, first_seen_at, last_seen_at
                    ) VALUES (?, 'default', ?, 'a1', 'det', 'failure', 'obs',
                              'delivery', NULL, 'loc:2', 'pk-obs-only',
                              ?, 'ref', 'valid', ?, ?)""",
                    ('occ-o-%d' % idx, tk, 'anc-o-%d' % idx, NOW, NOW),
                )
            # Insert single-task cluster (2 occurrences, 1 task) -> MUST be excluded.
            for idx in (1, 2):
                conn.execute(
                    """INSERT INTO occurrences(
                        occurrence_id, scope, task_key, attempt_id, detector_id,
                        kind, mechanism, stage, reason, location, problem_key,
                        anchor, source_ref, status, first_seen_at, last_seen_at
                    ) VALUES (?, 'default', 'issue-5', ?, 'det', 'failure', 'single',
                              'delivery', 'err', 'loc:3', 'pk-single-task',
                              ?, 'ref', 'valid', ?, ?)""",
                    ('occ-s-%d' % idx, 'a%d' % idx, 'anc-s-%d' % idx, NOW, NOW),
                )
            # Insert observation_gap=1 rows with non-empty reason -> MUST be excluded.
            for idx, tk in enumerate(('issue-6', 'issue-7'), start=1):
                conn.execute(
                    """INSERT INTO occurrences(
                        occurrence_id, scope, task_key, attempt_id, detector_id,
                        kind, mechanism, stage, reason, location, problem_key,
                        anchor, source_ref, observation_gap, status,
                        first_seen_at, last_seen_at
                    ) VALUES (?, 'default', ?, 'a1', 'det', 'failure', 'gap',
                              'delivery', 'has_reason', 'loc:4', 'pk-obs-gap',
                              ?, 'ref', 1, 'valid', ?, ?)""",
                    ('occ-g-%d' % idx, tk, 'anc-g-%d' % idx, NOW, NOW),
                )
            conn.commit()

        leads = goals_planner.read_problem_pool_leads(self.root)
        self.assertEqual([item['poolId'] for item in leads], ['pk-qualified'])
        self.assertEqual(leads[0]['distinctTasks'], 2)

    def test_issue_registry_reads_open_intents_and_published_readonly(self):
        reg = issue_registry.IssueRegistry(self.root, clock=lambda: NOW)
        claim = reg.claim('fp-1', kind='failure', mechanism='timeout',
                          location='swarm/x.py', draft_digest='d1',
                          payload_digest='p1', marker='m1', daily_cap=5)
        self.assertTrue(claim.get('intentId') or claim.get('intent'))
        leads = goals_planner.read_issue_registry_leads(self.root)
        self.assertEqual(len(leads), 1)
        self.assertEqual(leads[0]['status'], 'intent')
        self.assertEqual(leads[0]['mechanism'], 'timeout')


class PromptAndOutputDiagnosticsTests(LifecycleCase):
    def setUp(self):
        super().setUp()
        goals_module.save(self.root, [_goal('g-core', priority='P0', labels=['core'])],
                          at=NOW, repo=REPO)
        _write_snapshot(self.root, snapshot(issues=[
            issue(10, labels=['agent-ready', 'core'],
                  goalJudgement={'goalId': 'g-core', 'reason': 'hit', 'goalsVersion': 1}),
        ]))

    def test_prompt_forbids_tools_commands_files_and_names_required_keys(self):
        inputs = goals_planner.collect_planner_inputs(self.root, repo=REPO)
        prompt = goals_planner.build_planner_prompt(inputs)
        lowered = prompt.lower()
        self.assertIn('never invoke tools', lowered)
        self.assertIn('shell commands', lowered)
        self.assertIn('read local files', lowered)
        for key in ('"summary"', '"draftGoals"', '"changes"',
                    '"evidenceIssues"', '"evidencePoolIds"', '"proposedMatches"'):
            self.assertIn(key, prompt)

    def test_collect_planner_inputs_strips_version_stats_tasks_and_bounds_history(self):
        large_rows = [
            {
                'version': ver,
                'label': 'v%d' % ver,
                'at': NOW + ver * 1000,
                'sampleSize': 50,
                'completed': 40,
                'failed': 10,
                'inProgress': 0,
                'completionRate': 0.8,
                'avgDurationMs': 12345.0,
                'durationUnknown': 0,
                'interventionRate': 0.1,
                'interventionUnknown': 0,
                'tasks': [
                    {'taskKey': 'issue-%d-%d' % (ver, idx), 'title': 'huge ' * 20}
                    for idx in range(50)
                ],
            }
            for ver in range(1, 9)
        ]
        large_rows.append({
            'version': None,
            'label': 'pre-goals',
            'at': None,
            'sampleSize': 100,
            'completed': 90,
            'failed': 10,
            'inProgress': 0,
            'completionRate': 0.9,
            'avgDurationMs': 9999.0,
            'durationUnknown': 0,
            'interventionRate': 0.05,
            'interventionUnknown': 0,
            'tasks': [{'taskKey': 'pre-%d' % idx} for idx in range(100)],
        })
        with mock.patch.object(goals_module, 'version_stats',
                               return_value={'stats': large_rows}):
            inputs = goals_planner.collect_planner_inputs(self.root, repo=REPO)
        projected = inputs['trustedConfig']['versionStats']
        # Keeps current version (1) + most recent versions within cap + pre-goals aggregate.
        versioned = [row for row in projected if row.get('version') is not None]
        self.assertEqual(len(versioned), goals_planner.MAX_VERSION_STATS)
        self.assertIn(1, [row['version'] for row in versioned])
        self.assertEqual(len([row for row in projected if row.get('version') is None]), 1)
        for row in projected:
            self.assertNotIn('tasks', row)
            self.assertIn('sampleSize', row)
            self.assertIn('completionRate', row)
        prompt = goals_planner.build_planner_prompt(inputs)
        self.assertNotIn('"tasks"', prompt)
        self.assertNotIn('pre-99', prompt)

    def test_empty_stdout_raises_planner_empty_output_distinct_from_invalid_json(self):
        fake_empty = subprocess.CompletedProcess(
            args=['agy'], returncode=0, stdout='   \n\t  ', stderr='')
        with mock.patch.object(goals_planner.subprocess, 'run',
                               return_value=fake_empty):
            with self.assertRaises(goals_planner.GoalsPlannerError) as ctx:
                goals_planner._invoke_planner_agent('prompt', agent='agy')
        self.assertEqual(ctx.exception.code, 'planner_empty_output')

        with self.assertRaises(goals_planner.GoalsPlannerError) as empty_ctx:
            goals_planner._strip_json_fences('   ')
        self.assertEqual(empty_ctx.exception.code, 'planner_empty_output')

        with self.assertRaises(goals_planner.GoalsPlannerError) as bad_ctx:
            goals_planner._strip_json_fences('{not-json')
        self.assertEqual(bad_ctx.exception.code, 'planner_output_invalid')


if __name__ == '__main__':
    unittest.main()
