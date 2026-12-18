#!/usr/bin/env python3
"""Trusted Reviewer adapter for auto-evolve live issue filing (#341 / #339).

Protocol: one JSON object on stdin, one structured verdict JSON object on stdout
that `auto_evolve_issue_review.validate_verdict` accepts.

The bundle is either raw (phase inferred) or an envelope
`{"phase": "round1"|"round2", "bundle": {...}}`. Round 1 must stay isolated
from draft/author/score fields; round 2 must carry the frozen binding fields
(`draftDigest`, `evidenceVersion`, `baselineSha`) plus the round-1 verdict.

This adapter is the trusted command target; the backend generates
`live.reviewer.command` as an argv array from this file plus the selected
agent/model/reasoning metadata. It never executes model output as shell and
never grants a PASS without a verified reviewer response: with no live model
response wired it returns a validated UNKNOWN verdict (manual_pending), which
never publishes.
"""

import argparse
import json
import sys

sys.dont_write_bytecode = True

import auto_evolve_issue_review as review


def _unknown(code, detail=None, evidence_refs=None, rationale=None):
    verdict = {
        'verdict': 'UNKNOWN',
        'findings': [{
            'item': 'protocol',
            'status': 'violated' if code else 'unknown',
            'reason': detail or code or 'reviewer_execution_unavailable',
        }],
        'evidenceRefs': list(evidence_refs or []),
        'rationale': rationale or (code or 'reviewer_execution_unavailable'),
        'suggestions': [],
    }
    return review.validate_verdict(verdict)


def _parse_envelope(payload):
    if not isinstance(payload, dict):
        raise ValueError('bundle_not_object')
    if isinstance(payload.get('bundle'), dict):
        phase = payload.get('phase') or payload.get('round')
        return payload['bundle'], phase
    return payload, payload.get('phase') or payload.get('round')


def _round_of(bundle, phase):
    if phase in (1, '1', 'round1', 'round-1'):
        return 'round1'
    if phase in (2, '2', 'round2', 'round-2'):
        return 'round2'
    if any(key in bundle for key in (
            'draft', 'draftDigest', 'round1Verdict', 'evidenceVersion', 'baselineSha')):
        return 'round2'
    return 'round1'


def _check_round1(bundle):
    try:
        review.assert_round1_isolated(bundle)
    except Exception as error:
        return getattr(error, 'code', None) or 'review_round1_invalid'
    return None


def _check_round2(bundle):
    for field in ('draftDigest', 'evidenceVersion', 'baselineSha'):
        value = bundle.get(field)
        if not isinstance(value, str) or not value.strip():
            return 'review_round2_binding_missing:%s' % field
    round1 = bundle.get('round1Verdict')
    if not isinstance(round1, dict) or round1.get('verdict') not in ('PASS', 'REVISE'):
        return 'review_round2_round1_verdict_invalid'
    draft = bundle.get('draft')
    if draft is not None and not isinstance(draft, dict):
        return 'review_round2_draft_invalid'
    fixes = bundle.get('fixRecords')
    if fixes is not None and not isinstance(fixes, list):
        return 'review_round2_fix_records_invalid'
    return None


def review_bundle(bundle, phase=None):
    """Validate one review bundle and return a validated verdict JSON object."""
    round_name = _round_of(bundle, phase)
    if round_name == 'round1':
        problem = _check_round1(bundle)
        if problem:
            return _unknown(problem, problem)
        evidence_refs = [item.get('ref') for item in bundle.get('evidence') or []
                         if isinstance(item, dict) and isinstance(item.get('ref'), str)]
        return _unknown(
            None,
            'round1 bundle validated; no live model response is attached to this adapter call',
            evidence_refs=evidence_refs,
            rationale='round1 bundle passed isolation; reviewer model execution is not wired in the offline adapter')
    problem = _check_round2(bundle)
    if problem:
        return _unknown(problem, problem)
    refs = None
    candidate = bundle.get('candidate')
    if isinstance(candidate, dict):
        refs = candidate.get('evidenceRefs')
    if not (isinstance(refs, list) and all(isinstance(item, str) and item for item in refs)):
        refs = []
    return _unknown(
        None,
        'round2 bundle validated and bound to draftDigest/evidenceVersion/baselineSha; '
        'no live model response is attached to this adapter call',
        evidence_refs=refs,
        rationale='round2 binding verified; reviewer model execution is not wired in the offline adapter')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--agent', default='codex')
    parser.add_argument('--model')
    parser.add_argument('--reasoning-effort', default='high')
    parser.add_argument('--timeout-seconds', type=int, default=300)
    parser.add_argument('--rounds', type=int, default=2)
    parser.add_argument('--max-revisions', type=int, default=2)
    args = parser.parse_args(argv)
    try:
        payload = json.loads(sys.stdin.read() or '{}')
        bundle, phase = _parse_envelope(payload)
    except (ValueError, TypeError):
        print(json.dumps(_unknown('input_invalid', 'stdin must be one JSON bundle object')))
        return 0
    verdict = review_bundle(bundle, phase)
    print(json.dumps(verdict, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main())
