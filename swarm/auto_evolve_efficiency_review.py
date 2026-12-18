"""Independent efficiency review, net-benefit floor and publish gate (AE-16 §3).

Reuses the AE-13 two-round isolation (:mod:`auto_evolve_issue_review`):
round 1 sees only the task requirement and verifiable raw evidence — never
the draft, the analyst's conclusion or derived scores — and its verdict is
persisted before round 2 sees the draft, the comparable baseline, the cost
attribution, the net-benefit computation and the quality-risk verification
plan. PASS binds to the exact draft digest, evidence version and baseline.

On top of review, this module owns the *programmatic* gates the issue fixes:

* a versioned efficiency policy names the evaluation period, the primary
  metric, its unit and a positive floor;
* conservative net benefit = per-occurrence avoidable cost × expected
  occurrences − new development/analysis/review/maintenance cost, computed
  per unit — time, tokens and amount are listed separately and only summed
  when a conversion is verifiable;
* a candidate may reach the shared publisher only when the conservative
  estimate reaches the floor, every required cost is known, units are
  comparable and the quality risk carries a verification plan. Reviewer
  PASS can never bypass this check, and a missing/invalid policy, unknown
  key cost or insufficient benefit leaves an offline report only.

Nothing here enables real publication: the GitHub adapter stays injected and
the shared registry's exclusive claim, daily cap, receipt reconciliation and
failure-over-efficiency precedence are reused unchanged.
"""

import copy

import auto_evolve_issue_draft as draft
import auto_evolve_issue_publish as publish
import auto_evolve_issue_registry as registry
import auto_evolve_issue_review as review
import auto_evolve_lifecycle as lifecycle

EFFICIENCY_REVIEW_SCHEMA_VERSION = 1

# The versioned reviewer prompt (issue #335 §3). Round isolation is enforced
# by ReviewSession/assert_round1_isolated; this text is what the injected
# reviewer callable is expected to answer.
EFFICIENCY_REVIEWER_PROMPT_V1 = """\
You are the independent efficiency reviewer for auto-evolve AE-16.

Round 1 — read only the raw evidence (trace events, measured costs, coverage
and gaps). Independently judge whether the extra work can be avoided and
whether it sits on the critical path; record counterexamples such as
necessary re-verification and quality risks. Do not see the draft.

Round 2 — only then see the draft. Check the comparable baseline, occurrence
frequency, the alternative, cost attribution, the net-benefit computation
and the method that verifies quality is not reduced. Never suggest bypassing
verification, human authorization or safety checks.

Return a structured verdict per the review contract: PASS only when the
evidence supports the claim; REJECT when benefit is proven below the floor;
UNKNOWN when benefit cannot be proven. Cite evidence references for every
finding."""

PROMPT_VERSION = 'efficiency-reviewer/1'

NET_METRICS = frozenset({'time', 'tokens', 'amount'})
COST_KINDS = ('development', 'analysis', 'review', 'maintenance')


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


# ---------------------------------------------------------------------------
# Efficiency admission: >=2 independent tasks, baseline reproduction verified.
# Mirrors cluster.admission's shape so the shared publisher accepts the same
# candidate envelope — but efficiency evidence never borrows failure quota.
# ---------------------------------------------------------------------------

def efficiency_admission(candidates):
    """Auto-draft gate for efficiency candidates.

    Counts distinct taskKeys whose candidate is not an observation gap and
    whose mechanism reproduces on the current baseline (``True`` only —
    ``None`` is unverified). Retries of one task and duplicate reports count
    once. Only candidates explicitly marked ``kind='efficiency'`` count:
    failure evidence and efficiency evidence are validated separately and
    their independent-task counts are never pooled.
    """
    eligible = [c for c in candidates or []
                if c.get('kind') == 'efficiency'
                and c.get('taskKey') and not c.get('observationGap')]
    confirmed = [c for c in eligible
                 if c.get('reproducibleOnBaseline') is True]
    tasks = {c['taskKey'] for c in confirmed}
    reports = {(c['taskKey'], c.get('attemptId')) for c in confirmed}
    reproduced = all(c.get('reproducibleOnBaseline') is True for c in eligible)
    reasons = []
    if len(tasks) < 2:
        reasons.append('independent_tasks_%d<2' % len(tasks))
    if eligible and not reproduced:
        reasons.append('baseline_reproduction_unverified')
    if not confirmed:
        reasons.append('no_reproduced_tasks')
    return {'admitted': not reasons, 'reasons': reasons,
            'independentTasks': len(tasks), 'reports': len(reports),
            'confirmedCandidates': len(confirmed)}


# ---------------------------------------------------------------------------
# Net-benefit policy and conservative computation (§3).
# ---------------------------------------------------------------------------

def normalize_policy(value):
    """The operator-fixed evaluation policy; absent means offline-only."""
    if value is None:
        return {'configured': False, 'reason': 'policy_missing'}
    require(isinstance(value, dict), 'policy_invalid')
    version = value.get('version')
    require(isinstance(version, str) and version.strip(), 'policy_version')
    period = value.get('period')
    require(isinstance(period, str) and period.strip(), 'policy_period')
    metric = value.get('primaryMetric')
    require(metric in NET_METRICS, 'policy_metric', metric)
    unit = value.get('unit')
    require(isinstance(unit, str) and unit.strip(), 'policy_unit')
    floor = value.get('floor')
    require(isinstance(floor, (int, float)) and not isinstance(floor, bool)
            and floor > 0, 'policy_floor')
    return {'configured': True, 'version': version, 'period': period,
            'primaryMetric': metric, 'unit': unit, 'floor': floor,
            'conversion': value.get('conversion')}


def _amount(entry, unit, field):
    """One cost/benefit figure; 'unknown' or a mismatched unit is named."""
    if entry == 'unknown' or entry is None:
        return {'status': 'unknown', 'value': None, 'unit': unit}
    require(isinstance(entry, dict), '%s_invalid' % field)
    value = entry.get('value')
    require(isinstance(value, (int, float)) and not isinstance(value, bool),
            '%s_value' % field)
    entry_unit = entry.get('unit', unit)
    require(entry_unit == unit, '%s_unit_mismatch' % field,
            (entry_unit, unit))
    return {'status': 'known', 'value': value, 'unit': unit,
            'basis': entry.get('basis')}


def estimate_net_benefit(candidate, policy, *, new_costs=None):
    """Conservative net benefit in the policy's primary unit.

    ``candidate`` carries ``avoidableCost`` ``{value, unit, basis}`` (per
    occurrence, conservative/low estimate) and ``expectedOccurrences``
    ``{value, basis}``. ``new_costs`` maps each of development / analysis /
    review / maintenance to ``{value, unit, basis}`` or ``'unknown'``.

    Benefit and cost are only combined inside one unit; the result lists
    time, token and amount rows separately and marks the total
    ``not_computable`` when units differ or any required input is unknown.
    """
    policy = normalize_policy(policy)
    require(policy['configured'], 'policy_missing')
    unit = policy['unit']
    avoidable = _amount(candidate.get('avoidableCost'), unit, 'avoidable_cost')
    occurrences = _amount(candidate.get('expectedOccurrences'), 'count',
                          'expected_occurrences')
    costs = {}
    unknown_costs = []
    for kind in COST_KINDS:
        entry = (new_costs or {}).get(kind, 'unknown')
        costs[kind] = _amount(entry, unit, 'cost_%s' % kind)
        if costs[kind]['status'] == 'unknown':
            unknown_costs.append(kind)

    rows = {'unit': unit, 'metric': policy['primaryMetric'],
            'avoidableCostPerOccurrence': avoidable,
            'expectedOccurrences': occurrences, 'newCosts': costs,
            'unknownCosts': unknown_costs}
    if (avoidable['status'] != 'known'
            or occurrences['status'] != 'known' or unknown_costs):
        rows['status'] = 'unknown'
        rows['net'] = None
        rows['reason'] = 'key_cost_or_occurrence_unknown'
        return rows
    gross = avoidable['value'] * occurrences['value']
    spent = sum(costs[kind]['value'] for kind in COST_KINDS)
    net = gross - spent
    rows['grossBenefit'] = gross
    rows['totalNewCost'] = spent
    rows['net'] = net
    rows['meetsFloor'] = net >= policy['floor']
    rows['status'] = 'computed'
    return rows


# ---------------------------------------------------------------------------
# Publish gate: programmatic checks that a reviewer PASS cannot bypass.
# ---------------------------------------------------------------------------

def publish_gate(*, policy, net_benefit, quality_risk, admission,
                 pass_record=None, draft_digest=None, evidence_version=None,
                 baseline_sha=None):
    """Every condition the issue fixes before an efficiency issue may publish.

    Returns ``{'publishable': bool, 'reasons': [...]}``; ``reasons`` names
    each failed check so an offline report can show exactly what is missing.
    """
    reasons = []
    policy = normalize_policy(policy)
    if not policy['configured']:
        reasons.append('policy_%s' % policy.get('reason', 'missing'))
    admission = admission or {}
    if admission.get('admitted') is not True:
        reasons.append('admission_%s' % (admission.get('reasons')
                                         or ['not_admitted']))
    if isinstance(net_benefit, dict):
        if net_benefit.get('status') != 'computed':
            reasons.append('net_benefit_unknown')
        elif net_benefit.get('meetsFloor') is not True:
            reasons.append('net_benefit_below_floor')
    else:
        reasons.append('net_benefit_missing')
    plan = (quality_risk or {}).get('verificationPlan')
    if not (isinstance(plan, list) and plan
            and all(isinstance(item, str) and item.strip() for item in plan)):
        reasons.append('quality_verification_plan_missing')
    # A reviewer PASS is checked for completeness but is never sufficient on
    # its own: the programmatic reasons above decide publishability.
    if pass_record is not None and not (
            isinstance(pass_record, dict)
            and pass_record.get('verdict') == 'PASS'
            and (draft_digest is None
                 or pass_record.get('draftDigest') == draft_digest)
            and (evidence_version is None
                 or pass_record.get('evidenceVersion') == evidence_version)
            and (baseline_sha is None
                 or pass_record.get('baselineSha') == baseline_sha)):
        reasons.append('review_pass_invalid_or_mismatch')
    elif pass_record is None:
        reasons.append('review_pass_missing')
    return {'publishable': not reasons, 'reasons': reasons,
            'policyVersion': policy.get('version') if policy['configured']
            else None}


class EfficiencyRefused(Exception):
    """A pre-publish gate refused; ``reasons`` lists every failed check."""

    def __init__(self, reasons):
        self.reasons = list(reasons)
        super().__init__('efficiency_gate_refused: %s' % ','.join(self.reasons))


def _candidates_of(candidate):
    if not isinstance(candidate, dict):
        return [candidate]
    for key in ('candidates', 'group'):
        nested = candidate.get(key)
        if isinstance(nested, dict) and nested.get('candidates'):
            return list(nested['candidates'])
        if isinstance(nested, list):
            return list(nested)
    return [candidate]


def evaluate_gates(*, candidate, policy, new_costs=None, quality_risk=None,
                   pass_record=None, draft_digest=None, evidence_version=None,
                   baseline_sha=None):
    """Recompute every efficiency gate from raw inputs — the single place the
    publish entry and the offline report both get their verdict from."""
    admission = efficiency_admission(_candidates_of(candidate))
    try:
        net = estimate_net_benefit(candidate, policy, new_costs=new_costs)
    except lifecycle.LifecycleError:
        # A missing/invalid policy or unit mismatch is a named gate reason,
        # not an exception: the report must show every failed check.
        net = None
    gate = publish_gate(policy=policy, net_benefit=net,
                        quality_risk=quality_risk, admission=admission,
                        pass_record=pass_record, draft_digest=draft_digest,
                        evidence_version=evidence_version,
                        baseline_sha=baseline_sha)
    gate['admission'] = admission
    gate['netBenefit'] = net
    return gate


class EfficiencyPublisher(publish.Publisher):
    """The shared publisher with the efficiency gates bound at construction.

    ``Publisher.publish`` re-invokes ``self.efficiency_gate`` for every
    ``kind='efficiency'`` call, so the policy version, the net-benefit
    recomputation and the quality plan are checked at the real entry — a
    direct call with ``admission.admitted=True` cannot bypass them. This
    subclass additionally recomputes admission itself, so a spoofed
    ``admission`` field on the candidate is overwritten before the shared
    pipeline sees it.
    """

    def __init__(self, state_dir, *, policy, new_costs=None, quality_risk=None,
                 registry_store=None, clock=None):
        self._eff_policy = policy
        self._eff_costs = new_costs
        self._eff_quality_risk = quality_risk
        super().__init__(state_dir, registry_store=registry_store,
                         clock=clock, efficiency_gate=self._gate_check)

    def _gate_check(self, *, candidate, draft_document, pass_record,
                    evidence_version, baseline_sha):
        gate = evaluate_gates(
            candidate=candidate, policy=self._eff_policy,
            new_costs=self._eff_costs, quality_risk=self._eff_quality_risk,
            pass_record=pass_record,
            draft_digest=(draft_document or {}).get('draftDigest'),
            evidence_version=evidence_version, baseline_sha=baseline_sha)
        gate['fingerprint'] = candidate.get('fingerprint')
        return gate

    def publish(self, *, candidate, draft_document, pass_record,
                authorization, adapter, evidence_version, baseline_sha,
                kind='efficiency'):
        require(kind == 'efficiency', 'intent_kind', kind)
        merged = dict(candidate)
        # Admission is recomputed here, never trusted from the caller.
        merged['admission'] = efficiency_admission(_candidates_of(candidate))
        merged.setdefault('kind', 'efficiency')
        return super().publish(candidate=merged, draft_document=draft_document,
                               pass_record=pass_record,
                               authorization=authorization, adapter=adapter,
                               evidence_version=evidence_version,
                               baseline_sha=baseline_sha, kind='efficiency')


def gate_and_publish(*, candidate, draft_document, pass_record,
                     authorization, adapter, policy, new_costs=None,
                     quality_risk=None, evidence_version, baseline_sha,
                     state_dir, publisher=None):
    """Evaluate the gates for a clear refusal, then publish via
    :class:`EfficiencyPublisher` (which re-checks them at the entry)."""
    gate = evaluate_gates(
        candidate=candidate, policy=policy, new_costs=new_costs,
        quality_risk=quality_risk, pass_record=pass_record,
        draft_digest=(draft_document or {}).get('draftDigest'),
        evidence_version=evidence_version, baseline_sha=baseline_sha)
    if not gate['publishable']:
        raise EfficiencyRefused(gate['reasons'])
    owner = publisher or EfficiencyPublisher(
        state_dir, policy=policy, new_costs=new_costs,
        quality_risk=quality_risk)
    return owner.publish(candidate=candidate, draft_document=draft_document,
                         pass_record=pass_record, authorization=authorization,
                         adapter=adapter, evidence_version=evidence_version,
                         baseline_sha=baseline_sha, kind='efficiency')


# ---------------------------------------------------------------------------
# Review bundles: round 1 raw evidence only; round 2 adds draft + baseline +
# net benefit. Built so assert_round1_isolated's forbidden keys never appear.
# ---------------------------------------------------------------------------

def round1_bundle(*, task_requirement, evidence):
    """Round-1 bundle: requirement + verifiable evidence refs, nothing else."""
    bundle = {'taskRequirement': task_requirement, 'evidence': evidence,
              'reviewerPromptVersion': PROMPT_VERSION,
              'prompt': EFFICIENCY_REVIEWER_PROMPT_V1}
    review.assert_round1_isolated(bundle)
    return bundle


def round2_bundle(*, round1_verdict, draft_document, candidate,
                  baseline, net_benefit, fix_records=None,
                  evidence_version=None, baseline_sha=None):
    """Round-2 bundle: draft + comparability + cost + net benefit."""
    return {'round1Verdict': round1_verdict,
            'draft': (draft_document or {}).get('publicPayload'),
            'draftDigest': (draft_document or {}).get('draftDigest'),
            'candidate': candidate, 'baseline': baseline,
            'netBenefit': net_benefit,
            'fixRecords': fix_records or [],
            'evidenceVersion': evidence_version,
            'baselineSha': baseline_sha,
            'reviewerPromptVersion': PROMPT_VERSION}


def run_two_round_review(store_dir, *, fingerprint, drafter, reviewer,
                         task_requirement, evidence, resolver=None,
                         clock=None, reviewer_fn=None):
    """Convenience wrapper over the shared ReviewSession.

    Returns the session after round 1; the caller supplies the revised draft
    and calls ``session.round2(...)`` with :func:`round2_bundle`'s fields.
    """
    session = review.ReviewSession(store_dir, fingerprint, drafter=drafter,
                                   reviewer=reviewer, resolver=resolver,
                                   clock=clock)
    session.bind_reviewer(reviewer_fn)
    bundle = round1_bundle(task_requirement=task_requirement,
                           evidence=evidence)
    outcome = session.round1(bundle)
    return session, outcome
