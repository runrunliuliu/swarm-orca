"""Task-tier classification, dispatch resolution and label write path (issue #260)."""
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

SCRIPTS = Path(__file__).resolve().parents[2] / 'skills' / 'auto-evolve' / 'scripts'


def _load(name, module_name=None):
    spec = importlib.util.spec_from_file_location(module_name or name,
                                                  SCRIPTS / ('%s.py' % name))
    module = importlib.util.module_from_spec(spec)
    sys.path.insert(0, str(SCRIPTS))
    try:
        spec.loader.exec_module(module)
    finally:
        sys.path.remove(str(SCRIPTS))
    return module


task_tier = _load('task_tier')
_rpc_module = None


def _rpc():
    global _rpc_module
    if _rpc_module is None:
        _rpc_module = _load('rpc', 'auto_evolve_rpc')
    return _rpc_module


ISSUE = {'number': 260, 'title': 'feat(quota-routing): tier issues',
         'body': '## 背景\nQuota Routing 已支持 light/standard/heavy',
         'labels': ['agent-ready']}


class ParseVerdictTests(unittest.TestCase):
    def test_classified_verdict(self):
        verdict = task_tier.parse_verdict('{"tier": "heavy", "reason": "cross-env"}')
        self.assertEqual(verdict, {'status': 'classified', 'tier': 'heavy',
                                   'reason': 'cross-env'})

    def test_fenced_and_trailing_prose(self):
        verdict = task_tier.parse_verdict(
            'Answer:\n```json\n{"tier":"light","reason":"small"}\n```\nDone.')
        self.assertEqual(verdict['tier'], 'light')

    def test_insufficient_is_not_a_failure(self):
        verdict = task_tier.parse_verdict('{"insufficient": true, "reason": "no body"}')
        self.assertEqual(verdict['status'], 'insufficient')

    def test_malformed_is_invalid_verdict(self):
        for raw in ('', 'no json here', '{"tier": "extreme"}',
                    '{"tier": "heavy", "insufficient": true}', '{"tier": "heavy", "reason": 3}'):
            with self.assertRaises(task_tier.TierError) as ctx:
                task_tier.parse_verdict(raw)
            self.assertEqual(ctx.exception.code, 'invalid_verdict')


class LabelTests(unittest.TestCase):
    def test_tier_labels_split_valid_and_invalid(self):
        valid, invalid = task_tier.tier_labels(
            ['agent-ready', 'task-tier:heavy', 'task-tier:bogus', 'task-tier:'])
        self.assertEqual(valid, {'heavy'})
        self.assertEqual(invalid, ['task-tier:bogus', 'task-tier:'])

    def test_non_tier_labels_ignored(self):
        self.assertEqual(task_tier.tier_labels(['task-tierx:heavy', 'tier:light']), (set(), []))


class ResolveTierTests(unittest.TestCase):
    def test_unique_label_wins(self):
        decision = task_tier.resolve_tier(['task-tier:light', 'bug'])
        self.assertEqual((decision['tier'], decision['source']), ('light', 'label'))

    def test_missing_label_uses_verdict(self):
        decision = task_tier.resolve_tier(['bug'], verdict={'tier': 'heavy', 'reason': 'x'})
        self.assertEqual((decision['tier'], decision['source']), ('heavy', 'reclassify'))

    def test_conflicting_labels_use_verdict(self):
        decision = task_tier.resolve_tier(
            ['task-tier:light', 'task-tier:heavy'], verdict={'tier': 'standard'})
        self.assertEqual((decision['tier'], decision['source']), ('standard', 'reclassify'))
        self.assertTrue(decision['conflict'])

    def test_invalid_tier_label_conflicts(self):
        decision = task_tier.resolve_tier(['task-tier:extreme'])
        self.assertEqual(decision['source'], 'default')
        self.assertEqual(decision['tier'], 'standard')
        self.assertTrue(decision['conflict'])

    def test_insufficient_verdict_falls_back_to_standard(self):
        decision = task_tier.resolve_tier([], verdict={'insufficient': True, 'reason': 'thin'})
        self.assertEqual((decision['tier'], decision['source']), ('standard', 'default'))
        self.assertIn('insufficient_info', decision['reason'])

    def test_no_label_no_verdict_defaults(self):
        decision = task_tier.resolve_tier([])
        self.assertEqual((decision['tier'], decision['source']), ('standard', 'default'))
        self.assertEqual(decision['reason'], 'no_tier_label')

    def test_scope_change_bypasses_label(self):
        verdict = {'tier': 'heavy', 'reason': 'now covers ssh+wsl'}
        decision = task_tier.resolve_tier(['task-tier:light'], verdict=verdict,
                                           scope_changed=True)
        self.assertEqual((decision['tier'], decision['source']), ('heavy', 'reclassify'))

    def test_scope_change_without_verdict_still_defaults(self):
        decision = task_tier.resolve_tier(['task-tier:light'], scope_changed=True)
        self.assertEqual((decision['tier'], decision['source']), ('standard', 'default'))
        self.assertEqual(decision['reason'], 'scope_changed_without_verdict')


class DigestTests(unittest.TestCase):
    def test_digest_stable_and_scope_sensitive(self):
        base = task_tier.classification_digest(ISSUE)
        self.assertEqual(base, task_tier.classification_digest(dict(ISSUE)))
        self.assertNotEqual(base, task_tier.classification_digest(ISSUE, scope='ssh+wsl'))
        changed = dict(ISSUE, body=ISSUE['body'] + 'more')
        self.assertNotEqual(base, task_tier.classification_digest(changed))

    def test_prompt_carries_contract(self):
        prompt = task_tier.classification_prompt(ISSUE, scope='local only')
        self.assertIn('light', prompt)
        self.assertIn('standard', prompt)
        self.assertIn('heavy', prompt)
        self.assertIn('insufficient', prompt)
        self.assertIn('local only', prompt)


class LabelPlanTests(unittest.TestCase):
    def test_add_only_when_missing(self):
        plan = task_tier.label_plan(['bug', 'task-tier:light'], 'heavy')
        self.assertEqual(plan['addLabels'], ['task-tier:heavy'])
        self.assertEqual(plan['removeLabels'], ['task-tier:light'])
        self.assertFalse(plan['unchanged'])

    def test_already_correct_is_unchanged(self):
        plan = task_tier.label_plan(['bug', 'task-tier:heavy'], 'heavy')
        self.assertEqual(plan, {'addLabels': [], 'removeLabels': [], 'unchanged': True})

    def test_invalid_tier_label_removed(self):
        plan = task_tier.label_plan(['task-tier:bogus'], 'light')
        self.assertEqual(plan['addLabels'], ['task-tier:light'])
        self.assertEqual(plan['removeLabels'], ['task-tier:bogus'])

    def test_non_tier_labels_never_touched(self):
        plan = task_tier.label_plan(['bug', 'p0', 'task-tierx:heavy'], 'light')
        self.assertEqual(plan['addLabels'], ['task-tier:light'])
        self.assertEqual(plan['removeLabels'], [])

    def test_verified_requires_exactly_one(self):
        self.assertTrue(task_tier.labels_verified(['a', 'task-tier:heavy'], 'heavy'))
        self.assertFalse(task_tier.labels_verified(['task-tier:heavy', 'task-tier:light'], 'heavy'))
        self.assertFalse(task_tier.labels_verified(['task-tier:bogus'], 'heavy'))


class ApplyLabelsTests(unittest.TestCase):
    def setUp(self):
        self.labels = ['bug']
        self.writes = []

    def transport(self, metadata, runtime_id, method, params, timeout):
        if method == 'github.workItem':
            return {'ok': True, 'result': {'labels': list(self.labels)}}
        if method == 'github.updateIssue':
            self.writes.append(params)
            updates = params['updates']
            self.labels = [l for l in self.labels
                           if l not in (updates.get('removeLabels') or [])]
            self.labels += [l for l in (updates.get('addLabels') or [])
                            if l not in self.labels]
            return {'ok': True, 'result': {}}
        raise AssertionError('unexpected %s' % method)

    def args(self, **overrides):
        base = {'metadata': 'm', 'runtime_id': 'rt', 'repo': 'id:repo', 'issue': 7,
                'tier': 'heavy', 'timeout': 30}
        base.update(overrides)
        return SimpleNamespace(**base)

    def test_preview_sends_nothing(self):
        result = task_tier.apply_labels(self.args(), self.transport)
        self.assertEqual(result['mode'], 'preview')
        self.assertFalse(result['sent'])
        self.assertEqual(self.writes, [])

    def test_execute_writes_and_reads_back(self):
        result = task_tier.apply_labels(self.args(), self.transport, execute=True)
        self.assertEqual(result['mode'], 'applied')
        self.assertTrue(result['verified'])
        self.assertEqual(len(self.writes), 1)
        updates = self.writes[0]['updates']
        self.assertEqual(updates, {'addLabels': ['task-tier:heavy'], 'removeLabels': []})

    def test_execute_replaces_conflicting_tier(self):
        self.labels = ['bug', 'task-tier:light', 'task-tier:stale']
        result = task_tier.apply_labels(self.args(), self.transport, execute=True)
        self.assertTrue(result['verified'])
        updates = self.writes[0]['updates']
        self.assertEqual(updates['addLabels'], ['task-tier:heavy'])
        self.assertEqual(sorted(updates['removeLabels']),
                         ['task-tier:light', 'task-tier:stale'])
        self.assertIn('bug', self.labels)

    def test_already_correct_never_writes(self):
        self.labels = ['bug', 'task-tier:heavy']
        result = task_tier.apply_labels(self.args(), self.transport, execute=True)
        self.assertEqual(result['mode'], 'unchanged')
        self.assertEqual(self.writes, [])

    def test_read_back_mismatch_is_reported(self):
        def stubborn(metadata, runtime_id, method, params, timeout):
            if method == 'github.workItem':
                return {'ok': True, 'result': {'labels': ['bug']}}
            return {'ok': True, 'result': {}}
        result = task_tier.apply_labels(self.args(), stubborn, execute=True)
        self.assertEqual(result['mode'], 'applied')
        self.assertFalse(result['verified'])


class BackfillTierTests(unittest.TestCase):
    """``backfill_tier`` — the judge-hint write that never overwrites (#555)."""

    def setUp(self):
        self.labels = ['bug']
        self.writes = []

    def transport(self, metadata, runtime_id, method, params, timeout):
        if method == 'github.workItem':
            return {'ok': True, 'result': {'labels': list(self.labels)}}
        if method == 'github.updateIssue':
            self.writes.append(params)
            updates = params['updates']
            self.labels = [l for l in self.labels
                           if l not in (updates.get('removeLabels') or [])]
            self.labels += [l for l in (updates.get('addLabels') or [])
                            if l not in self.labels]
            return {'ok': True, 'result': {}}
        raise AssertionError('unexpected %s' % method)

    def args(self, **overrides):
        base = {'metadata': 'm', 'runtime_id': 'rt', 'repo': 'id:repo', 'issue': 7,
                'tier': 'heavy', 'timeout': 30}
        base.update(overrides)
        return SimpleNamespace(**base)

    def test_execute_classifies_unlabeled_issue(self):
        result = task_tier.backfill_tier(self.args(), self.transport,
                                         tier='heavy', execute=True)
        self.assertEqual(result['status'], 'classified')
        self.assertTrue(result['verified'])
        self.assertEqual(len(self.writes), 1)
        self.assertEqual(self.writes[0]['updates'],
                         {'addLabels': ['task-tier:heavy'], 'removeLabels': []})
        self.assertEqual(self.labels, ['bug', 'task-tier:heavy'])

    def test_preview_never_writes(self):
        result = task_tier.backfill_tier(self.args(), self.transport,
                                         tier='heavy')
        self.assertEqual(result['status'], 'planned')
        self.assertEqual(self.writes, [])

    def test_existing_valid_label_is_never_replaced(self):
        self.labels = ['bug', 'task-tier:light']
        result = task_tier.backfill_tier(self.args(), self.transport,
                                         tier='heavy', execute=True)
        self.assertEqual(result['status'], 'unchanged')
        self.assertEqual(result['tier'], 'light')
        self.assertEqual(self.writes, [])
        self.assertEqual(self.labels, ['bug', 'task-tier:light'])

    def test_conflicting_valid_labels_are_never_arbitrated(self):
        self.labels = ['task-tier:light', 'task-tier:heavy']
        result = task_tier.backfill_tier(self.args(), self.transport,
                                         tier='standard', execute=True)
        self.assertEqual(result['status'], 'unchanged')
        self.assertIsNone(result['tier'])
        self.assertEqual(result['labelTiers'], ['heavy', 'light'])
        self.assertEqual(self.writes, [])

    def test_invalid_tier_labels_alone_do_not_count_as_classification(self):
        self.labels = ['bug', 'task-tier:bogus']
        result = task_tier.backfill_tier(self.args(), self.transport,
                                         tier='heavy', execute=True)
        self.assertEqual(result['status'], 'classified')
        updates = self.writes[0]['updates']
        self.assertEqual(updates['addLabels'], ['task-tier:heavy'])
        self.assertEqual(updates['removeLabels'], ['task-tier:bogus'])

    def test_verify_mismatch_is_reported_not_raised(self):
        def stubborn(metadata, runtime_id, method, params, timeout):
            if method == 'github.workItem':
                return {'ok': True, 'result': {'labels': ['bug']}}
            return {'ok': True, 'result': {}}
        result = task_tier.backfill_tier(self.args(), stubborn,
                                         tier='heavy', execute=True)
        self.assertEqual(result['status'], 'verify_failed')
        self.assertFalse(result['verified'])
        self.assertEqual(result['labelsAfter'], ['bug'])

    def test_out_of_contract_tier_rejected(self):
        with self.assertRaises(task_tier.TierError) as ctx:
            task_tier.backfill_tier(self.args(), self.transport,
                                    tier='extreme', execute=True)
        self.assertEqual(ctx.exception.code, 'invalid_tier')
        self.assertEqual(self.writes, [])


class RefillCandidateTierTests(unittest.TestCase):
    """rpc.refill_candidate forwards taskTier and records its source."""

    def setUp(self):
        self.rpc = _rpc()
        self.seen = []
        self.quota = {
            'mode': 'auto', 'taskTier': 'heavy', 'decisionId': 'd1', 'decidedAt': 1,
            'selectedCandidateId': 'a',
            'rankedCandidates': [{
                'candidateId': 'a', 'agent': 'pi', 'profile': 'default',
                'modelId': 'm', 'poolId': 'pool', 'eligible': True,
                'skipReasons': [], 'summary': 's'}],
            'poolSnapshots': {'pool': {'poolId': 'pool'}}}

    def transport(self, metadata, runtime_id, method, params, timeout):
        self.seen.append((method, params))
        return {'ok': True, 'result': self.quota}

    def args(self):
        return SimpleNamespace(metadata='m', runtime_id='rt', status_timeout=5)

    def params(self):
        return {'clientMutationId': 'mut-1', 'startupAgent': 'pi'}

    def test_task_tier_forwarded_and_recorded(self):
        decision = {'tier': 'heavy', 'source': 'label', 'reason': None}
        admission = self.rpc.refill_candidate(
            self.args(), self.params(), self.transport, task_tier_decision=decision)
        method, params = self.seen[0]
        self.assertEqual(method, 'agent.quota.recommend')
        self.assertEqual(params['taskTier'], 'heavy')
        self.assertEqual(admission['taskTier']['source'], 'label')
        self.assertEqual(admission['taskTier']['tier'], 'heavy')

    def test_no_decision_sends_no_task_tier(self):
        self.rpc.refill_candidate(self.args(), self.params(), self.transport)
        _, params = self.seen[0]
        self.assertNotIn('taskTier', params)
        self.assertNotIn('taskTier', self.rpc.refill_candidate(
            self.args(), self.params(), self.transport) or {})

    def test_echo_mismatch_refuses(self):
        self.quota['taskTier'] = 'standard'
        with self.assertRaises(self.rpc.RpcError) as ctx:
            self.rpc.refill_candidate(
                self.args(), self.params(), self.transport,
                task_tier_decision={'tier': 'heavy', 'source': 'label'})
        self.assertIn('task_tier_not_honored', str(ctx.exception))

    def test_recorded_tier_split_keeps_issue_tier_on_the_admission(self):
        # Issue #561: a mentored heavy Worker is admitted at standard while the
        # ledger still records the issue's own heavy dispatch tier.
        self.quota['taskTier'] = 'standard'
        admission = self.rpc.refill_candidate(
            self.args(), self.params(), self.transport,
            task_tier_decision={'tier': 'standard', 'source': 'default'},
            recorded_task_tier_decision={'tier': 'heavy', 'source': 'label'})
        _, params = self.seen[0]
        self.assertEqual(params['taskTier'], 'standard')
        self.assertEqual(admission['taskTier']['tier'], 'heavy')
        self.assertEqual(admission['taskTier']['source'], 'label')
        self.assertEqual(admission['admissionTaskTier']['tier'], 'standard')

    def test_invalid_tier_refuses_before_rpc(self):
        with self.assertRaises(self.rpc.RpcError):
            self.rpc.refill_candidate(
                self.args(), self.params(), self.transport,
                task_tier_decision={'tier': 'extreme'})
        self.assertEqual(self.seen, [])


class CliTests(unittest.TestCase):
    def test_resolve_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'issue.json'
            path.write_text(json.dumps({**ISSUE, 'labels': ['task-tier:heavy']}))
            out = __import__('io').StringIO()
            import contextlib
            with contextlib.redirect_stdout(out):
                code = task_tier.main(['resolve', '--issue-file', str(path)])
            self.assertEqual(code, 0)
            decision = json.loads(out.getvalue())
            self.assertEqual((decision['tier'], decision['source']), ('heavy', 'label'))
            self.assertIn('inputDigest', decision)

    def test_labels_cli_offline_plan(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'issue.json'
            path.write_text(json.dumps({'number': 7, 'labels': ['bug']}))
            out = __import__('io').StringIO()
            import contextlib
            with contextlib.redirect_stdout(out):
                code = task_tier.main(['labels', '--issue-file', str(path),
                                       '--tier', 'light'])
            self.assertEqual(code, 0)
            result = json.loads(out.getvalue())
            self.assertEqual(result['plan']['addLabels'], ['task-tier:light'])


class ResolveDispatchTests(unittest.TestCase):
    """task_tier.resolve_dispatch: verdict entry + digest staleness (#260)."""

    ISSUE = {'number': 260, 'title': 't', 'body': 'b', 'labels': []}

    def entry(self, **overrides):
        base = {'tier': 'heavy', 'reason': 'r',
                'inputDigest': task_tier.classification_digest(self.ISSUE),
                'scope': None}
        base.update(overrides)
        return base

    def test_label_survives_unrelated_stale_verdict(self):
        # P1 regression: a stale verdict must not relabel an authoritative tag.
        issue = dict(self.ISSUE, labels=['task-tier:heavy'])
        decision = task_tier.resolve_dispatch(
            issue, self.entry(inputDigest='bogus'))
        self.assertEqual(decision['tier'], 'heavy')
        self.assertEqual(decision['source'], 'label')

    def test_stale_verdict_falls_back_only_when_relied_on(self):
        issue = dict(self.ISSUE, labels=['task-tier:light', 'task-tier:heavy'])
        decision = task_tier.resolve_dispatch(
            issue, self.entry(inputDigest='bogus'))
        self.assertEqual((decision['tier'], decision['source']), ('standard', 'default'))
        self.assertIn('stale_verdict', decision['reason'])

    def test_stale_verdict_with_scope_change_still_defaults(self):
        issue = dict(self.ISSUE, labels=['task-tier:light'])
        decision = task_tier.resolve_dispatch(
            issue, self.entry(inputDigest='bogus', scopeChanged=True))
        self.assertEqual((decision['tier'], decision['source']), ('standard', 'default'))
        self.assertIn('stale_verdict', decision['reason'])

    def test_fresh_verdict_reclassifies_scope_change(self):
        issue = dict(self.ISSUE, labels=['task-tier:light'])
        scope = 'local + SSH + WSL'
        decision = task_tier.resolve_dispatch(
            issue, self.entry(scope=scope, scopeChanged=True,
                              inputDigest=task_tier.classification_digest(
                                  issue, scope=scope)))
        self.assertEqual((decision['tier'], decision['source']), ('heavy', 'reclassify'))


class JudgeTierTests(unittest.TestCase):
    """resolve_dispatch judge-cache tier source and priority (issue #528)."""

    ISSUE = {'number': 528, 'title': 't', 'body': 'b', 'labels': []}

    def judgement(self, tier='light', reason='small fix'):
        return {'goalId': None, 'reason': 'no goal', 'taskTier': tier,
                'tierReason': reason, 'judgedAt': 1, 'goalsVersion': 3}

    def verdict_entry(self, **overrides):
        base = {'tier': 'heavy', 'reason': 'r',
                'inputDigest': task_tier.classification_digest(self.ISSUE)}
        base.update(overrides)
        return base

    def test_judge_tier_is_the_source_after_label_and_verdict(self):
        issue = dict(self.ISSUE, goalJudgement=self.judgement())
        decision = task_tier.resolve_dispatch(issue, None)
        self.assertEqual((decision['tier'], decision['source']),
                         ('light', 'judge'))
        self.assertIn('judge: small fix', decision['reason'])

    def test_label_and_fresh_verdict_beat_judge(self):
        labeled = dict(self.ISSUE, labels=['task-tier:heavy'],
                       goalJudgement=self.judgement('light'))
        decision = task_tier.resolve_dispatch(labeled, None)
        self.assertEqual((decision['tier'], decision['source']),
                         ('heavy', 'label'))
        issue = dict(self.ISSUE, goalJudgement=self.judgement('light'))
        decision = task_tier.resolve_dispatch(issue, self.verdict_entry())
        self.assertEqual((decision['tier'], decision['source']),
                         ('heavy', 'reclassify'))

    def test_stale_verdict_and_insufficient_fall_through_to_judge(self):
        issue = dict(self.ISSUE, goalJudgement=self.judgement('heavy'))
        decision = task_tier.resolve_dispatch(
            issue, self.verdict_entry(inputDigest='bogus'))
        self.assertEqual((decision['tier'], decision['source']),
                         ('heavy', 'judge'))
        self.assertIn('stale_verdict', decision['reason'])
        decision = task_tier.resolve_dispatch(
            issue, self.verdict_entry(insufficient=True, tier=None))
        self.assertEqual((decision['tier'], decision['source']),
                         ('heavy', 'judge'))

    def test_invalid_or_missing_judge_tier_stays_default(self):
        for judgement in (None, 'x', {'taskTier': 'enormous'},
                          {'taskTier': None}, {'taskTier': 3}):
            with self.subTest(judgement=judgement):
                issue = dict(self.ISSUE)
                if judgement is not None:
                    issue['goalJudgement'] = judgement
                decision = task_tier.resolve_dispatch(issue, None)
                self.assertEqual((decision['tier'], decision['source']),
                                 ('standard', 'default'))

    def test_judge_is_a_recorded_dispatch_source(self):
        # rpc.py validates --task-tier-source against SOURCES; the judge
        # source must be representable there too.
        self.assertIn('judge', task_tier.SOURCES)

    def test_scope_changed_dispatch_never_reuses_the_judge_hint(self):
        # An explicit scope change invalidates every issue-derived tier —
        # the judge cache only describes the original issue body.
        issue = dict(self.ISSUE, goalJudgement=self.judgement('light'))
        entry = self.verdict_entry(tier=None, insufficient=True,
                                   reason='thin', scopeChanged=True)
        decision = task_tier.resolve_dispatch(issue, entry)
        self.assertEqual((decision['tier'], decision['source']),
                         ('standard', 'default'))
        # A stale verdict under scopeChanged lands on the same fallback.
        entry = self.verdict_entry(inputDigest='bogus', scopeChanged=True)
        decision = task_tier.resolve_dispatch(issue, entry)
        self.assertEqual((decision['tier'], decision['source']),
                         ('standard', 'default'))
        self.assertIn('stale_verdict', decision['reason'])

    def test_bad_tier_reason_does_not_void_a_valid_tier(self):
        issue = dict(self.ISSUE, goalJudgement={
            'taskTier': 'light', 'tierReason': 9})
        decision = task_tier.resolve_dispatch(issue, None)
        self.assertEqual((decision['tier'], decision['source']),
                         ('light', 'judge'))


class PhaseOneSamplesTests(unittest.TestCase):
    """Fixed #257-style samples: same issue, different dispatch scope (#260)."""

    BODY = ('## 背景\nQuota Routing 已支持 light/standard/heavy\n'
            '## 验收\n- done')

    def sample(self, scope):
        return {'number': 257, 'title': 'fix(quota): routing edge',
                'body': self.BODY, 'labels': ['agent-ready'],
                'acceptance': 'done', 'crossEnvImpact': scope}

    def verdict_for(self, issue, scope):
        # Stand-in for the classifier agent: heavy iff scope crosses hosts.
        tier = 'heavy' if 'ssh' in scope.lower() or 'wsl' in scope.lower() else 'light'
        return {'tier': tier, 'reason': 'scope=%s' % scope,
                'scope': scope,
                'inputDigest': task_tier.classification_digest(issue, scope=scope)}

    def test_same_issue_different_scope_different_digest_and_tier(self):
        local = self.sample('local only')
        remote = self.sample('local + SSH + WSL')
        self.assertNotEqual(task_tier.classification_digest(local, scope='local only'),
                            task_tier.classification_digest(remote, scope='local + SSH + WSL'))
        local_decision = task_tier.resolve_dispatch(
            local, self.verdict_for(local, 'local only'))
        remote_decision = task_tier.resolve_dispatch(
            remote, self.verdict_for(remote, 'local + SSH + WSL'))
        self.assertEqual(local_decision['tier'], 'light')
        self.assertEqual(remote_decision['tier'], 'heavy')
        # The temporary re-judgment never rewrites the issue's own labels.
        self.assertEqual(local['labels'], ['agent-ready'])
        self.assertEqual(remote['labels'], ['agent-ready'])

    def test_scope_changed_verdict_is_per_dispatch_only(self):
        issue = dict(self.sample('local + SSH + WSL'), labels=['task-tier:light'])
        entry = self.verdict_for(issue, 'local + SSH + WSL')
        entry['scopeChanged'] = True
        decision = task_tier.resolve_dispatch(issue, entry)
        self.assertEqual((decision['tier'], decision['source']), ('heavy', 'reclassify'))
        self.assertIn('task-tier:light', issue['labels'])


class BackfillTests(unittest.TestCase):
    def setUp(self):
        self.issues = {1: ['bug'], 2: ['bug', 'task-tier:light'],
                       3: ['bug', 'task-tier:bogus'], 4: ['bug']}
        self.writes = []

    def transport(self, metadata, runtime_id, method, params, timeout):
        if method == 'github.workItem':
            number = params['number']
            return {'ok': True, 'result': {'labels': list(self.issues[number])}}
        if method == 'github.updateIssue':
            self.writes.append(params)
            updates = params['updates']
            labels = self.issues[params['number']]
            self.issues[params['number']] = (
                [l for l in labels if l not in (updates.get('removeLabels') or [])]
                + [l for l in (updates.get('addLabels') or []) if l not in labels])
            return {'ok': True, 'result': {}}
        raise AssertionError('unexpected %s' % method)

    def args(self, tmp, **overrides):
        verdicts = Path(tmp) / 'verdicts.json'
        verdicts.write_text(json.dumps({
            '1': {'tier': 'heavy', 'reason': 'broad'},
            '3': 'not json at all',
            '4': {'insufficient': True, 'reason': 'thin body'},
        }))
        base = {'metadata': 'm', 'runtime_id': 'rt', 'repo': 'id:repo',
                'issues': '1,2,3,4', 'query': None, 'limit': None,
                'verdicts_file': str(verdicts), 'execute': False, 'timeout': 30}
        base.update(overrides)
        return SimpleNamespace(**base)

    def test_backfill_classifies_plans_and_retries(self):
        with tempfile.TemporaryDirectory() as tmp:
            result = task_tier.backfill(self.args(tmp), self.transport)
        by_issue = {row['issue']: row for row in result['results']}
        self.assertEqual(by_issue[1]['status'], 'planned')
        self.assertEqual(by_issue[1]['tier'], 'heavy')
        self.assertEqual(by_issue[2]['status'], 'unchanged')
        self.assertEqual(by_issue[2]['tier'], 'light')
        self.assertEqual(by_issue[3]['status'], 'classifier_error')
        self.assertEqual(by_issue[4]['status'], 'insufficient')
        self.assertEqual(result['retry'], [3])
        self.assertEqual(self.writes, [])

    def test_backfill_execute_writes_and_verifies(self):
        with tempfile.TemporaryDirectory() as tmp:
            result = task_tier.backfill(self.args(tmp, execute=True), self.transport)
        by_issue = {row['issue']: row for row in result['results']}
        self.assertEqual(by_issue[1]['status'], 'classified')
        self.assertTrue(by_issue[1]['verified'])
        self.assertIn('task-tier:heavy', self.issues[1])
        self.assertIn('bug', self.issues[1])
        # Issue 3 had an invalid tier label plus a bad verdict: no write.
        self.assertEqual(self.issues[3], ['bug', 'task-tier:bogus'])
        self.assertEqual(len(self.writes), 1)

    def test_backfill_missing_verdict_retries(self):
        with tempfile.TemporaryDirectory() as tmp:
            args = self.args(tmp)
            args.issues = '5'
            self.issues[5] = ['bug']
            result = task_tier.backfill(args, self.transport)
        self.assertEqual(result['results'][0]['status'], 'missing_verdict')
        self.assertEqual(result['retry'], [5])

    def test_backfill_rejects_malformed_parsed_verdicts(self):
        with tempfile.TemporaryDirectory() as tmp:
            args = self.args(tmp, issues='1,4')
            Path(args.verdicts_file).write_text(json.dumps({
                '1': {'status': 'classified'},
                '4': {'status': 'classified', 'tier': 'extreme'},
            }))
            result = task_tier.backfill(args, self.transport)
        by_issue = {row['issue']: row for row in result['results']}
        self.assertEqual(by_issue[1]['status'], 'classifier_error')
        self.assertEqual(by_issue[4]['status'], 'classifier_error')
        self.assertEqual(result['retry'], [1, 4])
        self.assertEqual(self.writes, [])

    def test_backfill_readback_mismatch_is_retryable(self):
        issues = {1: ['bug']}

        def transport(metadata, runtime_id, method, params, timeout):
            if method == 'github.workItem':
                return {'ok': True, 'result': {'labels': list(issues[params['number']])}}
            if method == 'github.updateIssue':
                return {'ok': True, 'result': {}}
            raise AssertionError('unexpected %s' % method)

        with tempfile.TemporaryDirectory() as tmp:
            args = self.args(tmp, issues='1', execute=True)
            Path(args.verdicts_file).write_text(json.dumps(
                {'1': {'tier': 'heavy', 'reason': 'broad'}}))
            result = task_tier.backfill(args, transport)
        row, = result['results']
        self.assertEqual(row['status'], 'verify_failed')
        self.assertFalse(row['verified'])
        self.assertEqual(result['retry'], [1])


class AfterCreateTests(unittest.TestCase):
    def setUp(self):
        self.labels = ['bug']
        self.writes = []

    def transport(self, metadata, runtime_id, method, params, timeout):
        if method == 'github.workItem':
            return {'ok': True, 'result': {'labels': list(self.labels)}}
        if method == 'github.updateIssue':
            self.writes.append(params)
            updates = params['updates']
            self.labels = ([l for l in self.labels
                            if l not in (updates.get('removeLabels') or [])]
                           + [l for l in (updates.get('addLabels') or [])
                              if l not in self.labels])
            return {'ok': True, 'result': {}}
        raise AssertionError('unexpected %s' % method)

    def args(self, tmp, **overrides):
        base = {'metadata': 'm', 'runtime_id': 'rt', 'repo': 'id:repo', 'issue': 9,
                'verdict_file': None, 'execute': True, 'timeout': 30}
        base.update(overrides)
        return SimpleNamespace(**base)

    def verdict_file(self, tmp, content):
        path = Path(tmp) / 'verdict.txt'
        path.write_text(content)
        return str(path)

    def test_classified_verdict_labels_issue(self):
        with tempfile.TemporaryDirectory() as tmp:
            args = self.args(tmp, verdict_file=self.verdict_file(
                tmp, '{"tier": "light", "reason": "small"}'))
            result = task_tier.after_create(args, self.transport)
        self.assertEqual(result['status'], 'classified')
        self.assertTrue(result['verified'])
        self.assertIn('task-tier:light', self.labels)

    def test_insufficient_and_error_never_block(self):
        with tempfile.TemporaryDirectory() as tmp:
            args = self.args(tmp, verdict_file=self.verdict_file(
                tmp, '{"insufficient": true, "reason": "no body"}'))
            result = task_tier.after_create(args, self.transport)
            self.assertEqual(result['status'], 'insufficient')
            args = self.args(tmp, verdict_file=self.verdict_file(tmp, 'garbage'))
            result = task_tier.after_create(args, self.transport)
            self.assertEqual(result['status'], 'classifier_error')
        self.assertEqual(self.writes, [])
        self.assertEqual(self.labels, ['bug'])

    def test_no_verdict_is_unclassified_not_default_write(self):
        with tempfile.TemporaryDirectory() as tmp:
            result = task_tier.after_create(self.args(tmp), self.transport)
        self.assertEqual(result['status'], 'unclassified')
        self.assertEqual(self.writes, [])

    def test_existing_label_wins(self):
        self.labels = ['bug', 'task-tier:heavy']
        with tempfile.TemporaryDirectory() as tmp:
            args = self.args(tmp, verdict_file=self.verdict_file(
                tmp, '{"tier": "light"}'))
            result = task_tier.after_create(args, self.transport)
        self.assertEqual(result['status'], 'unchanged')
        self.assertEqual(result['tier'], 'heavy')
        self.assertEqual(self.writes, [])

    def test_malformed_parsed_verdicts_never_block(self):
        with tempfile.TemporaryDirectory() as tmp:
            for content in ('{"status":"classified"}',
                            '{"status":"classified","tier":"extreme"}',
                            '{"status":"insufficient","tier":"light"}'):
                args = self.args(tmp, verdict_file=self.verdict_file(tmp, content))
                result = task_tier.after_create(args, self.transport)
                self.assertEqual((result['ok'], result['status']),
                                 (True, 'classifier_error'))
        self.assertEqual(self.writes, [])

    def test_readback_mismatch_reports_verify_failed(self):
        def transport(metadata, runtime_id, method, params, timeout):
            if method == 'github.workItem':
                return {'ok': True, 'result': {'labels': ['bug']}}
            if method == 'github.updateIssue':
                return {'ok': True, 'result': {}}
            raise AssertionError('unexpected %s' % method)

        with tempfile.TemporaryDirectory() as tmp:
            args = self.args(tmp, verdict_file=self.verdict_file(
                tmp, '{"tier": "light", "reason": "small"}'))
            result = task_tier.after_create(args, transport)
        self.assertEqual((result['ok'], result['status'], result['verified']),
                         (True, 'verify_failed', False))


if __name__ == '__main__':
    unittest.main()
