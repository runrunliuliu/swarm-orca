"""Root-cause fingerprinting, dedup and draft admission for AE-13.

Candidates arrive from detectors (failure analysis, AE-13) and, later, the
shared efficiency analysis (AE-16). The fingerprint is built from the
*verified mechanism* — mechanism + location + signature — never from the
detector type, so the same root cause reported by two analyzers lands on one
fingerprint and therefore one issue.

Admission to automatic issue drafting is deliberately strict:

* at least two *independent* tasks (distinct taskKey; retries of one task
  count once, duplicate reports count once);
* the mechanism must still reproduce on the current baseline
  (``reproducibleOnBaseline is True`` — ``None`` is unverified, not a pass);
* observation gaps (unconfirmed exit events) are listed separately and never
  count toward reproduction.
"""

import copy

import auto_evolve_lifecycle as lifecycle
import auto_evolve_trace as trace

CANDIDATE_KINDS = frozenset({'failure', 'efficiency'})
REPRODUCTION = frozenset({True, False, None})


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def fingerprint_for(candidate):
    """Stable fingerprint of a verified root cause.

    The digest covers mechanism, location and signature only. Detector name,
    task identity, timestamps and evidence references are deliberately
    excluded: two analyzers reporting the same mechanism must collide.
    """
    require(isinstance(candidate, dict), 'candidate_invalid')
    for field in ('mechanism', 'location', 'signature'):
        require(isinstance(candidate.get(field), str) and candidate[field],
                'candidate_field_required', field)
    body = {'mechanism': candidate['mechanism'],
            'location': candidate['location'],
            'signature': candidate['signature']}
    return lifecycle.digest(lifecycle.canonical(body))


def normalize_candidate(value):
    require(isinstance(value, dict), 'candidate_invalid')
    candidate = dict(value)
    kind = candidate.get('kind', 'failure')
    require(kind in CANDIDATE_KINDS, 'candidate_kind', kind)
    candidate['kind'] = kind
    candidate['taskKey'] = candidate.get('taskKey')
    require(candidate['taskKey'] is None
            or (isinstance(candidate['taskKey'], str) and candidate['taskKey']),
            'candidate_task_key')
    require(candidate.get('reproducibleOnBaseline') in REPRODUCTION,
            'candidate_reproduction', candidate.get('reproducibleOnBaseline'))
    require(candidate.get('observationGap') in (True, False, None),
            'candidate_observation_gap')
    refs = candidate.get('evidenceRefs')
    require(refs is None or (isinstance(refs, list)
                             and all(isinstance(item, str) and item for item in refs)),
            'candidate_evidence_refs')
    candidate['evidenceRefs'] = list(refs or [])
    outcome = candidate.get('outcome')
    require(outcome is None or outcome in trace.OUTCOME_LABELS,
            'candidate_outcome', outcome)
    candidate['outcome'] = outcome
    candidate['fingerprint'] = fingerprint_for(candidate)
    return candidate


def cluster_candidates(candidates):
    """Group candidates by fingerprint; one group per root cause."""
    groups = {}
    for raw in candidates:
        candidate = normalize_candidate(raw)
        group = groups.setdefault(candidate['fingerprint'], {
            'fingerprint': candidate['fingerprint'],
            'mechanism': candidate['mechanism'],
            'location': candidate['location'],
            'signature': candidate['signature'],
            'candidates': [],
            'cases': [],
            'kinds': set(),
        })
        group['candidates'].append(candidate)
        group['kinds'].add(candidate['kind'])
        label = candidate.get('case') or candidate.get('attemptId') \
            or candidate.get('taskKey') or len(group['cases'])
        group['cases'].append(label)
    for group in groups.values():
        group['kinds'] = sorted(group['kinds'])
        group['admission'] = admission(group['candidates'])
        group['observationGaps'] = [c for c in group['candidates']
                                    if c.get('observationGap')]
    return [groups[key] for key in sorted(groups)]


def admission(candidates):
    """The auto-draft gate; ``admitted`` never means publishable alone.

    Only a *confirmed failure* on an independent task counts toward the
    two-task minimum, and only when the mechanism reproduces on the current
    baseline. Recovered anomalies, unknown outcomes and efficiency-kind
    evidence are attached to the group but can never fill the quota — they
    are evaluated by their own analysis (#335), not borrowed here.
    """
    confirmed = [c for c in candidates
                 if c.get('taskKey') and not c.get('observationGap')
                 and c.get('kind') == 'failure'
                 and c.get('outcome') == 'confirmed_failure']
    tasks = {c['taskKey'] for c in confirmed}
    # One task retried or reported twice still counts once.
    reports = {(c['taskKey'], c.get('attemptId')) for c in confirmed}
    reproduced = all(c.get('reproducibleOnBaseline') is True for c in confirmed)
    reasons = []
    if len(tasks) < 2:
        reasons.append('independent_tasks_%d<2' % len(tasks))
    if confirmed and not reproduced:
        reasons.append('baseline_reproduction_unverified')
    if not confirmed:
        reasons.append('no_confirmed_tasks')
    return {'admitted': not reasons, 'reasons': reasons,
            'independentTasks': len(tasks), 'reports': len(reports),
            'confirmedCandidates': len(confirmed)}


def dedup_across_sources(groups):
    """Failure and efficiency evidence for one root cause stay on one group.

    The shared registry enforces "one issue per fingerprint" at publish time;
    this view makes the merged evidence explicit for reviewers.
    """
    merged = copy.deepcopy(groups)
    for group in merged:
        group['sharedEvidence'] = {
            'kinds': group['kinds'],
            'candidateCount': len(group['candidates']),
        }
    return merged
