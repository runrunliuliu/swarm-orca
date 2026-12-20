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


if __name__ == '__main__':
    unittest.main()
