"""Unknown-pattern discovery for AE-13.

Versioned detectors only know their rules. Samples a detector cannot explain
— or where detectors disagree — go to an injected analyzer (an LLM call in
production, a fake in tests) that proposes *falsifiable* hypotheses. A
hypothesis is evidence for a human or a later detector candidate; it never
becomes a live rule by itself, and an analyzer timeout/failure/invalid output
leaves the sample ``pending_verification`` instead of blocking the pipeline.
"""

import time
import uuid

import auto_evolve_lifecycle as lifecycle

HYPOTHESIS_SCHEMA_VERSION = 1
HYPOTHESIS_STATUSES = frozenset({
    'proposed', 'pending_verification', 'rejected', 'promoted',
})
MAX_ANALYSES_PER_RUN = 25


class AnalysisTimeout(Exception):
    """The injected analyzer exceeded its budget."""


class AnalysisFailed(Exception):
    """The injected analyzer returned an unusable result."""


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def _private_dir(path):
    from pathlib import Path
    path = Path(path)
    require(not path.is_symlink(), 'hypothesis_symlink_refused', str(path))
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


def hypothesis_id(value):
    return lifecycle.digest(lifecycle.canonical(value))[:32]


def normalize_hypothesis(value, *, sample_refs):
    """A hypothesis must name its claim, evidence, counter-evidence and how
    to falsify it — a vague 'something is wrong' is rejected, not stored."""
    require(isinstance(value, dict), 'hypothesis_invalid')
    claim = value.get('claim')
    require(isinstance(claim, str) and claim.strip(), 'hypothesis_claim_required')
    support = value.get('supportEvidence')
    require(isinstance(support, list) and support
            and all(isinstance(item, str) and item for item in support),
            'hypothesis_support_required')
    counter = value.get('counterEvidence')
    require(isinstance(counter, list)
            and all(isinstance(item, str) and item for item in counter),
            'hypothesis_counter_invalid')
    method = value.get('validationMethod')
    require(isinstance(method, str) and method.strip(),
            'hypothesis_validation_required')
    require(value.get('falsifiable') is True, 'hypothesis_not_falsifiable')
    refs = value.get('sampleRefs')
    require(refs is None or (isinstance(refs, list) and set(refs) <= set(sample_refs)),
            'hypothesis_sample_refs')
    normalized = {
        'schemaVersion': HYPOTHESIS_SCHEMA_VERSION,
        'claim': claim.strip(),
        'supportEvidence': list(support),
        'counterEvidence': list(counter),
        'validationMethod': method.strip(),
        'falsifiable': True,
        'sampleRefs': sorted(set(refs or sample_refs)),
        'category': value.get('category') if value.get('category') in (
            'agent_decision', 'host_execution', 'external_dependency',
            'observability_gap') else 'unclassified',
    }
    normalized['hypothesisId'] = hypothesis_id(normalized)
    return normalized


def select_unexplained(detection_rows, *, max_samples=MAX_ANALYSES_PER_RUN):
    """Samples worth an analyst's budget: unexplained failures and
    contradictory detector answers. Bounded; never the whole corpus."""
    selected = []
    for row in detection_rows or []:
        detections = row.get('detections') or {}
        statuses = {value.get('status') for value in detections.values()}
        outcome = row.get('outcome')
        unexplained = (outcome == 'confirmed_failure'
                       and 'hit' not in statuses)
        contradictory = ('hit' in statuses and 'miss' in statuses
                         and len(statuses) > 1)
        if unexplained or contradictory:
            selected.append({'traceId': row.get('traceId'),
                             'taskKey': row.get('taskKey'),
                             'outcome': outcome,
                             'detections': detections,
                             'reason': 'unexplained_failure' if unexplained
                                       else 'contradictory_detections'})
        if len(selected) >= max_samples:
            break
    return selected


def discover(samples, analyzer, *, store_dir=None, budget=MAX_ANALYSES_PER_RUN,
             clock=time.time):
    """Run the injected analyzer over selected samples within budget.

    ``analyzer(sample) -> hypothesis dict`` may raise ``AnalysisTimeout`` or
    ``AnalysisFailed`` (or anything else — all become pending_verification).
    Results are appended to ``<store_dir>/hypotheses/<id>.json``; a repeated
    identical hypothesis dedups to the same id and is not rewritten.
    """
    require(callable(analyzer), 'analyzer_required')
    require(type(budget) is int and 0 <= budget <= MAX_ANALYSES_PER_RUN,
            'analysis_budget_invalid', budget)
    directory = _private_dir(store_dir / 'hypotheses') if store_dir else None
    outcomes = []
    for sample in (samples or [])[:budget]:
        sample_refs = [sample.get('traceId'), sample.get('taskKey')]
        record = {'sampleRefs': sorted(set(r for r in sample_refs if r)),
                  'status': 'pending_verification', 'hypothesis': None,
                  'error': None, 'at': int(clock() * 1000)}
        try:
            raw = analyzer(copy_sample(sample))
            hypothesis = normalize_hypothesis(raw, sample_refs=sample_refs)
            record['hypothesis'] = hypothesis
            record['status'] = 'proposed'
        except AnalysisTimeout as error:
            record['error'] = 'analysis_timeout'
        except AnalysisFailed as error:
            record['error'] = 'analysis_failed'
        except lifecycle.LifecycleError as error:
            record['error'] = 'invalid_hypothesis:%s' % error.code
        except Exception as error:  # analyzer bugs must not kill the run
            record['error'] = 'analysis_error:%s' % type(error).__name__
        if directory is not None and record['hypothesis'] is not None:
            path = directory / ('%s.json' % record['hypothesis']['hypothesisId'])
            if not path.exists():
                lifecycle._write_new(path, record['hypothesis'])
        outcomes.append(record)
    return {'schemaVersion': HYPOTHESIS_SCHEMA_VERSION,
            'analyzed': len(outcomes), 'budget': budget,
            'pending': sum(1 for row in outcomes
                           if row['status'] == 'pending_verification'),
            'proposed': sum(1 for row in outcomes if row['status'] == 'proposed'),
            'results': outcomes}


def copy_sample(sample):
    import copy
    return copy.deepcopy(sample)


def list_hypotheses(store_dir):
    directory = store_dir / 'hypotheses'
    if not directory.is_dir():
        return []
    import json
    rows = []
    for path in sorted(directory.glob('*.json')):
        rows.append(json.loads(path.read_bytes()))
    return rows


def register_detector_candidate(hypothesis, *, security_review=None,
                                isolated_validation=None):
    """A hypothesis may only become a *candidate* detector rule.

    Activation is a separate, reviewed step: this function records the
    candidate with both gates explicitly unset; ``activate_candidate``
    refuses until independent security review and isolated validation are on
    record. Nothing here writes to the live detector registry.
    """
    normalized = normalize_hypothesis(hypothesis, sample_refs=[
        ref for ref in hypothesis.get('sampleRefs', [])])
    return {'hypothesisId': normalized['hypothesisId'],
            'claim': normalized['claim'],
            'status': 'candidate',
            'securityReview': security_review,
            'isolatedValidation': isolated_validation,
            'activated': False}


def activate_candidate(candidate, *, security_review, isolated_validation):
    """Promote a candidate only with both independent gates passed."""
    require(isinstance(candidate, dict)
            and candidate.get('status') == 'candidate', 'candidate_invalid')
    require(security_review == 'passed', 'security_review_required')
    require(isolated_validation == 'passed', 'isolated_validation_required')
    return {**candidate, 'activated': True, 'status': 'promoted',
            'securityReview': security_review,
            'isolatedValidation': isolated_validation}
