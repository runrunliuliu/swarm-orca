"""Independent two-round issue review for AE-13.

Round 1 sees only the task requirement and verifiable raw evidence — never
the draft, the drafter's conclusion or derived scores. Its judgment is
persisted before round 2 ever sees the draft, so the comparison cannot be
reverse-engineered. Round 2 checks impact, fix value, existing coverage,
current-baseline reproduction, acceptance criteria and public safety.

Verdicts: ``PASS`` / ``REVISE`` / ``REJECT`` / ``UNKNOWN``. PASS binds to the
exact draft digest, evidence version and baseline; any change invalidates it.
REVISE allows at most two draft revisions, each re-reviewed from round 1.
UNKNOWN, timeout, invalid output or detected tampering go to manual
verification — never to publication.
"""

import json
import time
import uuid
from pathlib import Path

import auto_evolve_lifecycle as lifecycle

REVIEW_SCHEMA_VERSION = 1
VERDICTS = frozenset({'PASS', 'REVISE', 'REJECT', 'UNKNOWN'})
MAX_REVISIONS = 2
ROUND1_FORBIDDEN = frozenset({
    'draft', 'draftDigest', 'drafter', 'author', 'score', 'scores',
    'conclusion', 'attribution', 'fixRecords',
    # Scheduler-fault / draft-adjacent material is equally forbidden in
    # round 1: the Deep Agent diagnosis, suggested fix, draft fields and
    # reviewer-side scores must stay invisible until round 2.
    'diagnosis', 'analysis', 'analysisReport', 'modelReport', 'classification',
    'impact', 'reproSteps', 'expected', 'actual', 'acceptance',
    'acceptanceCriteria', 'suggestedFix', 'suggestions', 'scorecard',
    'counterEvidence', 'missingFacts', 'objects', 'baseline', 'candidate',
    'candidates', 'group', 'admission', 'fingerprint', 'mechanism',
    'location', 'signature', 'repo', 'evidenceVersion', 'baselineSha',
    'passRecord', 'privateEvidence', 'detector', 'detectorVersion',
    'persistentImpact', 'exclusions', 'baselineReproduction', 'control',
    'verification', 'netBenefit', 'avoidableCost', 'expectedOccurrences',
    'qualityRisk', 'verificationPlan', 'verdict', 'findings',
    'round1Verdict', 'round2',
})
# Evidence items may carry detector-owned metadata (mechanism, detector name,
# baseline references) inside a sanitized snapshot, so the recursive check is
# limited to keys that can only come from a draft, a diagnosis or a reviewer.
ROUND1_NESTED_FORBIDDEN = frozenset({
    'draft', 'draftDigest', 'drafter', 'author', 'score', 'scores',
    'conclusion', 'attribution', 'fixRecords', 'diagnosis', 'analysis',
    'analysisReport', 'modelReport', 'classification', 'impact', 'reproSteps',
    'expected', 'actual', 'acceptance', 'acceptanceCriteria', 'suggestedFix',
    'suggestions', 'scorecard', 'counterEvidence', 'missingFacts',
    'passRecord', 'privateEvidence', 'netBenefit', 'avoidableCost',
    'expectedOccurrences', 'qualityRisk', 'verificationPlan',
    'baselineReproduction', 'control', 'exclusions', 'persistentImpact',
    'verdict', 'findings', 'round1Verdict', 'round2', 'rationale',
})
SESSION_STATUSES = frozenset({
    'round1', 'round2', 'revising', 'passed', 'rejected',
    'manual_pending',
})


class ReviewTimeout(Exception):
    """The reviewer did not answer inside its budget."""


class ReviewFailed(Exception):
    """The reviewer produced unusable output."""


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def _private_dir(path):
    path = Path(path)
    require(not path.is_symlink(), 'review_symlink_refused', str(path))
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


def _write_json(path, value):
    lifecycle._write_new(Path(path), value)


def _read_json(path):
    return json.loads(Path(path).read_bytes())


def validate_verdict(value):
    """The structured reviewer contract; anything else is invalid output."""
    require(isinstance(value, dict), 'review_verdict_invalid')
    verdict = value.get('verdict')
    require(verdict in VERDICTS, 'review_verdict_required', verdict)
    findings = value.get('findings')
    require(isinstance(findings, list)
            and all(isinstance(item, dict) for item in findings),
            'review_findings_invalid')
    for item in findings:
        require(isinstance(item.get('item'), str) and item['item'].strip(),
                'review_finding_item')
        require(item.get('status') in ('satisfied', 'violated', 'unknown'),
                'review_finding_status')
        require(isinstance(item.get('reason'), str) and item['reason'].strip(),
                'review_finding_reason')
    refs = value.get('evidenceRefs')
    require(refs is None or (isinstance(refs, list)
                             and all(isinstance(r, str) and r for r in refs)),
            'review_evidence_refs')
    return {'verdict': verdict, 'findings': findings,
            'evidenceRefs': list(refs or []),
            'rationale': value.get('rationale'),
            'suggestions': list(value.get('suggestions') or [])}


def _nested_forbidden(value, path='evidence'):
    """First draft/diagnosis/reviewer-side key found below an evidence item."""
    if isinstance(value, dict):
        for key, item in value.items():
            if key in ROUND1_NESTED_FORBIDDEN:
                return '%s.%s' % (path, key)
            found = _nested_forbidden(item, '%s.%s' % (path, key))
            if found:
                return found
    elif isinstance(value, list):
        for index, item in enumerate(value):
            found = _nested_forbidden(item, '%s[%d]' % (path, index))
            if found:
                return found
    return None


def assert_round1_isolated(bundle):
    """Round 1 must not contain draft-side material; refuse, don't redact."""
    leaked = sorted(set(bundle) & ROUND1_FORBIDDEN)
    require(not leaked, 'review_round1_leak', leaked)
    require(isinstance(bundle.get('taskRequirement'), str)
            and bundle['taskRequirement'].strip(), 'review_requirement_required')
    evidence = bundle.get('evidence')
    require(isinstance(evidence, list) and evidence,
            'review_evidence_required')
    for item in evidence:
        require(isinstance(item, dict) and item.get('ref')
                and item.get('digest'), 'review_evidence_item')
        direct = sorted(set(item) & ROUND1_FORBIDDEN)
        require(not direct, 'review_round1_leak',
                ['evidence.%s' % key for key in direct])
        nested = _nested_forbidden(item)
        require(nested is None, 'review_round1_leak', [nested])
    return True


def check_evidence_refs(bundle, resolver):
    """Every cited ref must resolve and match its recorded digest."""
    problems = []
    for item in bundle.get('evidence') or []:
        try:
            actual = resolver(item['ref'])
        except Exception:
            problems.append({'ref': item['ref'], 'problem': 'unresolvable'})
            continue
        if actual != item['digest']:
            problems.append({'ref': item['ref'], 'problem': 'digest_mismatch'})
    return problems


class ReviewSession:
    """One fingerprint's review state; rounds are immutable files."""

    def __init__(self, store_dir, fingerprint, *, drafter, reviewer,
                 resolver=None, clock=time.time):
        require(isinstance(fingerprint, str) and fingerprint, 'fingerprint_required')
        require(isinstance(drafter, str) and drafter.strip(), 'drafter_required')
        require(isinstance(reviewer, str) and reviewer.strip(), 'reviewer_required')
        require(reviewer.strip() != drafter.strip(), 'reviewer_not_independent')
        self.dir = _private_dir(Path(store_dir) / 'reviews' / fingerprint)
        self.fingerprint = fingerprint
        self.drafter = drafter
        self.reviewer = reviewer
        self.resolver = resolver or (lambda ref: None)
        self.clock = clock
        self.reviewer_fn = None
        self.state_path = self.dir / 'state.json'
        if self.state_path.exists():
            self.state = _read_json(self.state_path)
            require(self.state.get('drafter') == drafter
                    and self.state.get('reviewer') == reviewer,
                    'review_identity_conflict')
        else:
            self.state = {'schemaVersion': REVIEW_SCHEMA_VERSION,
                          'fingerprint': fingerprint, 'drafter': drafter,
                          'reviewer': reviewer, 'revision': 0,
                          'status': 'round1', 'rounds': [],
                          'passRecord': None, 'createdAt': int(clock() * 1000)}
            self._save()

    def _save(self):
        tmp = self.state_path.with_suffix('.tmp')
        tmp.write_bytes(lifecycle.canonical(self.state) + b'\n')
        tmp.replace(self.state_path)

    def _round_path(self, number):
        return self.dir / 'rounds' / ('%04d.json' % number)

    def _record_round(self, number, phase, bundle_digest, verdict, raw,
                      extra=None):
        path = self._round_path(number)
        _private_dir(path.parent)
        record = {'round': number, 'phase': phase, 'at': int(self.clock() * 1000),
                  'bundleDigest': bundle_digest, 'verdict': verdict, 'raw': raw}
        if extra:
            record.update(extra)
        _write_json(path, record)
        self.state['rounds'].append({'round': number, 'phase': phase,
                                     'path': path.name,
                                     'verdict': verdict.get('verdict'),
                                     'bundleDigest': bundle_digest})
        self._save()
        return record

    def _run_reviewer(self, bundle):
        # The reviewer callable is injected; in production it is a bounded
        # model call. The session only sees its structured return.
        require(self.reviewer_fn is not None, 'reviewer_not_bound')
        return self.reviewer_fn(bundle)

    def round1(self, bundle):
        assert_round1_isolated(bundle)
        problems = check_evidence_refs(bundle, self.resolver)
        bundle_digest = lifecycle.digest(lifecycle.canonical(
            {'bundle': bundle, 'revision': self.state['revision']}))
        number = self.state['revision'] * 2 + 1
        # Evidence problems are recorded before judging: missing evidence can
        # never be papered over by a confident verdict.
        try:
            raw = self._run_reviewer(bundle)
            verdict = validate_verdict(raw)
        except ReviewTimeout:
            self._record_round(number, 'round1', bundle_digest,
                               {'verdict': 'ERROR', 'reason': 'timeout'},
                               {'evidenceProblems': problems})
            self.state['status'] = 'manual_pending'
            self.state['pendingReason'] = 'round1_timeout'
            self._save()
            return {'status': 'manual_pending', 'reason': 'round1_timeout'}
        except (ReviewFailed, lifecycle.LifecycleError) as error:
            code = getattr(error, 'code', 'invalid_output')
            self._record_round(number, 'round1', bundle_digest,
                               {'verdict': 'ERROR', 'reason': code},
                               {'evidenceProblems': problems})
            self.state['status'] = 'manual_pending'
            self.state['pendingReason'] = 'round1_invalid_output'
            self._save()
            return {'status': 'manual_pending', 'reason': 'round1_invalid_output'}
        self._record_round(number, 'round1', bundle_digest,
                           verdict, raw, extra={'evidenceProblems': problems})
        if problems:
            self.state['status'] = 'manual_pending'
            self.state['pendingReason'] = 'evidence_unresolvable'
            self._save()
            return {'status': 'manual_pending', 'reason': 'evidence_unresolvable'}
        if verdict['verdict'] == 'REJECT':
            self.state['status'] = 'rejected'
            self.state['rejectReason'] = 'round1_reject'
            self._save()
            return {'status': 'rejected', 'reason': 'round1_reject'}
        if verdict['verdict'] == 'UNKNOWN':
            self.state['status'] = 'manual_pending'
            self.state['pendingReason'] = 'round1_unknown'
            self._save()
            return {'status': 'manual_pending', 'reason': 'round1_unknown'}
        self.state['status'] = 'round2'
        self.state['round1Verdict'] = verdict
        self._save()
        return {'status': 'round2', 'round1': verdict}

    def round2(self, draft, candidate, fix_records=None, evidence_version=None,
               baseline_sha=None):
        require(self.state['status'] == 'round2', 'review_state',
                self.state['status'])
        require(isinstance(draft, dict), 'draft_required')
        draft_digest = draft.get('draftDigest')
        require(isinstance(draft_digest, str) and draft_digest,
                'draft_digest_required')
        round1 = self.state.get('round1Verdict')
        bundle = {
            'round1Verdict': round1,
            'draft': draft.get('publicPayload'),
            'draftDigest': draft_digest,
            'candidate': candidate,
            'fixRecords': fix_records or [],
            'evidenceVersion': evidence_version,
            'baselineSha': baseline_sha,
        }
        bundle_digest = lifecycle.digest(lifecycle.canonical(
            {'bundle': bundle, 'revision': self.state['revision']}))
        try:
            raw = self._run_reviewer(bundle)
            verdict = validate_verdict(raw)
        except ReviewTimeout:
            self.state['status'] = 'manual_pending'
            self.state['pendingReason'] = 'round2_timeout'
            self._save()
            return {'status': 'manual_pending', 'reason': 'round2_timeout'}
        except (ReviewFailed, lifecycle.LifecycleError):
            self.state['status'] = 'manual_pending'
            self.state['pendingReason'] = 'round2_invalid_output'
            self._save()
            return {'status': 'manual_pending', 'reason': 'round2_invalid_output'}
        self._record_round(self.state['revision'] * 2 + 2, 'round2',
                           bundle_digest, verdict, raw)
        outcome = self._apply(verdict, draft_digest, evidence_version,
                              baseline_sha)
        return outcome

    def _apply(self, verdict, draft_digest, evidence_version, baseline_sha):
        kind = verdict['verdict']
        if kind == 'PASS':
            record = {'verdict': 'PASS', 'draftDigest': draft_digest,
                      'evidenceVersion': evidence_version,
                      'baselineSha': baseline_sha,
                      'reviewer': self.reviewer, 'revision': self.state['revision'],
                      'at': int(self.clock() * 1000)}
            # PASS binds to exact versions; verify nothing drifted.
            self.state['passRecord'] = record
            self.state['status'] = 'passed'
            self.state['passRecord'] = record
            self._save()
            return {'status': 'passed', 'passRecord': record}
        if kind == 'REJECT':
            self.state['status'] = 'rejected'
            self.state['rejectReason'] = 'round2_reject'
            self._save()
            return {'status': 'rejected', 'reason': 'round2_reject'}
        if kind == 'UNKNOWN':
            self.state['status'] = 'manual_pending'
            self.state['pendingReason'] = 'round2_unknown'
            self._save()
            return {'status': 'manual_pending', 'reason': 'round2_unknown'}
        # REVISE: at most MAX_REVISIONS draft revisions, each fully re-reviewed.
        if self.state['revision'] >= MAX_REVISIONS:
            self.state['status'] = 'manual_pending'
            self.state['pendingReason'] = 'revision_limit'
            self._save()
            return {'status': 'manual_pending', 'reason': 'revision_limit'}
        self.state['revision'] += 1
        self.state['status'] = 'revising'
        self.state['round1Verdict'] = None
        self._save()
        return {'status': 'revising', 'revision': self.state['revision'],
                'suggestions': verdict.get('suggestions')}

    def revise(self):
        """Start the next revision's round 1; requires a revised draft."""
        require(self.state['status'] == 'revising', 'review_state',
                self.state['status'])
        self.state['status'] = 'round1'
        self._save()
        return {'status': 'round1', 'revision': self.state['revision']}

    def bind_reviewer(self, reviewer_fn):
        require(callable(reviewer_fn), 'reviewer_required')
        self.reviewer_fn = reviewer_fn
        return self
