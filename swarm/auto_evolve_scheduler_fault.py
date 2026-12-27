"""Scheduler-fault issue type, publish gate and two-round review (#568).

``scheduler_fault`` is deliberately *not* part of the failure/efficiency
clustering admission: a scheduler fault is one deduped watchdog event, not a
count of independent failed tasks. This module owns the independent evidence
chain the publish entry must recompute:

* a stable fingerprint over repo + component + failure stage + violated
  constraint + normalized root cause (time, terminal and business issue
  numbers are excluded);
* cross-round persistent impact with normal pause / permission / quota causes
  explicitly excluded;
* a trusted predefined detector plus an isolated baseline replay *and* a
  normal control, resolved through an injected trusted verifier — candidate
  booleans are claims, never proof; model-generated tests count only after
  independent approval and verified inclusion in that verifier;
* ``runrunliuliu/swarm-orca`` as the only trusted repository identity — no
  cross-repo borrowing and no ``allowed_repos`` widening;
* the shared two-round blind review contract with a stricter round-1
  allowlist, PASS re-read from the persisted ReviewSession and bound to the
  exact draft digest, evidence version and baseline, and outbound text
  pinned to the canonical ``publicPayload`` -> markdown derivation.

The publisher below only wraps :class:`auto_evolve_issue_publish.Publisher`;
registry dedup, the shared daily cap, persisted publish intent and
marker-only receipt reconciliation stay in the shared pipeline.
"""

import json
import re
from pathlib import Path

import auto_evolve_issue_draft as draft  # noqa: F401  (public surface parity)
import auto_evolve_issue_publish as publish
import auto_evolve_issue_review as review
import auto_evolve_lifecycle as lifecycle

SCHEDULER_FAULT_SCHEMA_VERSION = 1
KIND = 'scheduler_fault'
# First version is pinned to this exact repository identity — owner included.
# ``allowed_repos`` arguments are accepted for call-site compatibility but can
# never widen this set.
TRUSTED_REPOSITORIES = frozenset({'runrunliuliu/swarm-orca'})
TRUSTED_DETECTORS = frozenset({
    'auto_evolve_watchdog', 'watchdog', 'scheduler_watchdog',
})
TRUSTED_VERIFIERS = frozenset({
    'trusted_replay', 'auto_evolve_replay', 'scheduler_replay',
    'replay_verifier', 'watchdog_replay',
})
DETECTOR_STATUSES = frozenset({'hit', 'confirmed', 'reported', 'observed'})
REPRODUCED_STATUSES = frozenset({
    'reproduced', 'confirmed', 'hit', 'pass', 'failed_as_expected',
})
CONTROL_STATUSES = frozenset({'passed', 'control_passed', 'ok', 'success'})
MODEL_SOURCES = frozenset({'model', 'model_generated', 'generated',
                           'deep_agent', 'agent', 'llm'})

SCHEDULER_FAULT_REVIEWER_PROMPT_V1 = """\
You are the independent scheduler-fault reviewer for auto-evolve (#568).

Round 1 — read only the task requirement and the verifiable raw evidence
(watchdog event window, frozen replay pack, detector identity and digests).
Do not see the Deep Agent diagnosis, the draft, scores, attribution or the
suggested fix. Judge whether the evidence shows a persistent scheduler fault
that is not a normal pause, permission or quota limit.

Round 2 — only then see the draft. Check the isolated baseline reproduction,
the normal control, trusted-detector identity, repo scope, attribution,
sanitized public text and fix scope. PASS binds to the exact draft digest,
evidence version and baseline; any change requires re-review. Never suggest
bypassing authorization, triage, verification or safety checks.

Return the structured review verdict and cite evidence references."""

PROMPT_VERSION = 'scheduler-fault-reviewer/1'

# Scheduler round 1 is stricter than the shared guard: the bundle may carry
# only the requirement, evidence refs and the reviewer prompt. Detector-owned
# metadata stays inside ``snapshot``; draft/diagnosis material has no legal
# key at any level.
SCHEDULER_ROUND1_KEYS = frozenset({
    'taskRequirement', 'evidence', 'reviewerPromptVersion', 'prompt'})
SCHEDULER_ROUND1_ITEM_KEYS = frozenset({'ref', 'digest', 'summary', 'snapshot'})
# Draft-, diagnosis- and reviewer-side vocabulary is refused at *any* depth
# inside an evidence snapshot: the item allowlist bounds where such material
# may hide, this bounds what it may be named (``deepAgentConclusion`` and
# friends). Detector-owned metadata — detector, detectorVersion, baselineSha,
# mechanism, location, signature, fingerprint, taskDigest, traceId — is
# deliberately absent so legitimate replay/detector evidence still passes.
SCHEDULER_ROUND1_NESTED_BANNED = (
    'draft', 'deepagent', 'diagnosis', 'conclusion', 'suggestedfix',
    'passrecord', 'privateevidence', 'publicpayload', 'bodymarkdown',
    'drafter', 'author', 'score', 'verdict', 'finding', 'rationale',
    'suggestion', 'attribution', 'acceptance', 'expected', 'actual',
    'reprosteps', 'impact', 'exclusion', 'classification', 'netbenefit',
    'avoidablecost', 'qualityrisk', 'verificationplan', 'fixrecord',
    'counterevidence', 'missingfacts', 'modelreport', 'analysisreport',
    'analysis',
)

# Public scheduler-fault text is canonical ``publicPayload`` -> markdown. In
# addition to the shared sensitive scan, private runtime handles and markup
# injection are refused before they can reach the adapter.
SCHEDULER_PUBLIC_PATTERNS = (
    ('private_handle', re.compile(
        r'\b(?:term|run|msg|delivery|task|dispatch|worktree|session|attempt|'
        r'ctx|req|ana|seq|event)_[0-9a-z][0-9a-z-]{7,}\b', re.IGNORECASE)),
    ('private_handle_hyphen', re.compile(
        r'\b(?:term|run|task|dispatch|worktree|session|attempt|ctx|req|ana|'
        r'seq|event)-[0-9a-f]{8,}\b', re.IGNORECASE)),
    ('html_comment', re.compile(r'<!--')),
    ('ae_marker', re.compile(r'ae-fp:', re.IGNORECASE)),
)


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def _text(value):
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _pick(mapping, *keys):
    if not isinstance(mapping, dict):
        return None
    for key in keys:
        value = _text(mapping.get(key))
        if value is not None:
            return value
    return None


def _mapping(mapping, *keys):
    if not isinstance(mapping, dict):
        return None
    for key in keys:
        value = mapping.get(key)
        if isinstance(value, dict):
            return value
    return None


def _repo_identity(repo):
    return publish.repo_identity(repo)


def _trusted_repo(repo):
    return _repo_identity(repo) in TRUSTED_REPOSITORIES


def _norm_token(value):
    text = str(value).strip().lower()
    text = re.sub(r'[^a-z0-9]+', '_', text)
    return re.sub(r'_+', '_', text).strip('_') or None


def normalize_root_cause(value):
    """Normalize a root cause so volatile ids cannot fragment the fingerprint.

    Removes business issue references, epoch-ms timestamps, attempt /
    terminal / session / task / run / dispatch / worktree ids and long hex
    tokens before collapsing separators. Distinct mechanisms still differ;
    the same fault observed at different times or on different business
    issues produces the same root-cause token.
    """
    text = _text(value)
    if text is None:
        return None
    text = text.lower()
    text = re.sub(r'\b(?:issue|issues)\s*#?\d+\b|#\d+\b', ' ', text)
    text = re.sub(
        r'\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?'
        r'(?:z|[+-]\d{2}:?\d{2})?)?\b', ' ', text)
    text = re.sub(r'\b\d{10,}\b', ' ', text)
    text = re.sub(
        r'\b(?:att|attempt|term|terminal|session|task|run|dispatch|worktree|'
        r'ctx|req|ana|seq|event|msg|delivery)[-_][0-9a-zA-Z_-]+\b', ' ', text)
    text = re.sub(r'\b[0-9a-f]{8,}\b', ' ', text)
    return _norm_token(text)


def _fingerprint_parts(candidate):
    source = candidate if isinstance(candidate, dict) else {}
    if not any(_pick(source, key) for key in (
            'repo', 'targetRepo', 'projectRepo', 'component', 'stage',
            'constraint', 'rootCause')):
        for nested_key in ('fault', 'event', 'candidate', 'group'):
            nested = source.get(nested_key)
            items = nested.get('candidates') if isinstance(nested, dict) \
                else nested
            if isinstance(items, list) and items \
                    and isinstance(items[0], dict):
                source = items[0]
                break
            if isinstance(nested, dict) and any(
                    _pick(nested, key) for key in (
                        'repo', 'component', 'stage', 'constraint',
                        'rootCause')):
                source = nested
                break
    # Only an explicit ``repo`` identifies the target; ``targetRepo`` /
    # ``projectRepo`` aliases are checked for agreement at admission but can
    # never stand in for it.
    repo = _pick(source, 'repo')
    component = _pick(source, 'component', 'location', 'area', 'domain')
    stage = _pick(source, 'stage', 'failurePhase', 'phase', 'signal')
    constraint = _pick(source, 'constraint', 'violatedConstraint', 'reason',
                       'stopReason')
    root = _pick(source, 'rootCause', 'normalizedRootCause', 'mechanism',
                 'signature', 'classification')
    parts = {
        'repo': _repo_identity(repo),
        'component': _norm_token(component),
        'stage': _norm_token(stage),
        'constraint': _norm_token(constraint),
        'rootCause': normalize_root_cause(root),
    }
    parts['missing'] = [name for name in ('repo', 'component', 'stage',
                                          'constraint', 'rootCause')
                        if parts[name] is None]
    return parts


def scheduler_fault_fingerprint(candidate):
    """Stable dedup fingerprint; ``None`` when required parts are absent."""
    parts = _fingerprint_parts(candidate)
    if parts['missing']:
        return None
    body = {key: parts[key] for key in
            ('repo', 'component', 'stage', 'constraint', 'rootCause')}
    return lifecycle.digest(lifecycle.canonical(body))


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


def _kind_ok(candidate):
    declared = candidate.get('kind') if isinstance(candidate, dict) else None
    if declared is not None and declared != KIND:
        return False
    for item in _candidates_of(candidate):
        if isinstance(item, dict) and item.get('kind') not in (None, KIND):
            return False
    return True


def _persistent_impact(candidate):
    impact = _mapping(candidate, 'persistentImpact', 'impactEvidence',
                      'faultImpact', 'impactProof')
    if impact is None:
        return False, ['persistent_impact_missing']
    reasons = []
    positive = any(impact.get(key) is True for key in
                   ('crossRounds', 'sustained', 'persistent', 'recurring'))
    if impact.get('rounds') is not None or impact.get('episodes') is not None \
            or impact.get('recurrences') is not None:
        try:
            positive = positive or int(impact.get('rounds') or 0) >= 2 \
                or int(impact.get('episodes') or 0) >= 2 \
                or int(impact.get('recurrences') or 0) >= 1
        except (TypeError, ValueError):
            pass
    if impact.get('transient') is True or impact.get('oneOff') is True \
            or impact.get('singleRound') is True:
        reasons.append('transient_impact')
    if not positive:
        reasons.append('persistent_impact_unproven')
    return not reasons, reasons


def _exclusions(candidate):
    """Pause/permission/quota must each be explicitly ``False`` — a null or
    absent flag is unproven exclusion, not evidence of exclusion."""
    excluded = _mapping(candidate, 'exclusions', 'exclusion',
                        'excludedCauses', 'exclusionEvidence')
    if excluded is None:
        return False, ['exclusions_missing']
    reasons = []
    groups = (
        ('normal_pause', ('normalPause', 'pause', 'userPause',
                          'scheduledPause', 'plannedPause')),
        ('permission', ('permission', 'permissionDenied', 'permissionLimited',
                        'authorizationDenied', 'authzDenied')),
        ('quota', ('quota', 'quotaLimit', 'quotaExceeded', 'rateLimit',
                   'budgetExceeded', 'dailyCapExceeded')),
    )
    for reason, names in groups:
        values = [excluded[name] for name in names if name in excluded]
        if not values:
            reasons.append('exclusions_missing')
            continue
        if any(value is True for value in values):
            reasons.append('excluded_' + reason)
        elif any(value is not False for value in values):
            reasons.append('exclusions_invalid')
    return not reasons, reasons


def _detector_identity(candidate):
    detector = candidate.get('detector') if isinstance(candidate, dict) else None
    if isinstance(detector, str):
        return detector, _text(candidate.get('detectorVersion')), \
            _text(candidate.get('detectorStatus'))
    if isinstance(detector, dict):
        return (_text(detector.get('name') or detector.get('detector')),
                _text(detector.get('version')
                      or detector.get('detectorVersion')
                      or (candidate.get('detectorVersion')
                          if isinstance(candidate, dict) else None)),
                _text(detector.get('status')))
    return (_pick(candidate, 'detectorName'),
            _pick(candidate, 'detectorVersion', 'detector_version'),
            _pick(candidate, 'detectorStatus'))


def _detector(candidate):
    name, version, status = _detector_identity(candidate)
    reasons = []
    if name is None:
        reasons.append('detector_missing')
    elif name not in TRUSTED_DETECTORS:
        reasons.append('detector_untrusted')
    if not version:
        reasons.append('detector_version_missing')
    if status is not None and status not in DETECTOR_STATUSES:
        reasons.append('detector_status')
    return not reasons, reasons


def _reproduction_baseline(reproduction):
    return _pick(reproduction, 'baselineSha', 'baseline_sha', 'baseline')


def _reproduced(reproduction):
    if reproduction.get('reproduced') is True:
        return True
    if _text(reproduction.get('status')) in REPRODUCED_STATUSES:
        return True
    return _text(reproduction.get('result')) in REPRODUCED_STATUSES


def _control_passed(control):
    if control.get('passed') is True:
        return True
    if _text(control.get('status')) in CONTROL_STATUSES:
        return True
    return _text(control.get('result')) in CONTROL_STATUSES


def _model_generated(*mappings):
    for mapping in mappings:
        if not isinstance(mapping, dict):
            continue
        if mapping.get('modelGenerated') is True:
            return True
        for key in ('generatedBy', 'testOrigin', 'source', 'origin',
                    'producedBy'):
            value = mapping.get(key)
            if isinstance(value, str) and value.strip().lower() in MODEL_SOURCES:
                return True
    return False


def _approval_ok(candidate, *mappings):
    """Model-generated replay tests need independent approval *and* verified
    inclusion in the trusted verifier — an approval flag alone is not enough."""
    approval = candidate.get('independentApproval') \
        if isinstance(candidate, dict) else None
    if not isinstance(approval, dict):
        for mapping in mappings:
            approval = _mapping(mapping, 'independentApproval', 'approval')
            if isinstance(approval, dict):
                break
    if not isinstance(approval, dict):
        return False
    if approval.get('approved') is not True:
        return False
    if approval.get('includedInTrustedVerifier') is not True:
        return False
    if not _text(approval.get('approvedBy')):
        return False
    if approval.get('trustedVerifier') is True:
        return True
    verifier = _text(approval.get('verifier') or approval.get('approvedBy'))
    return verifier in TRUSTED_VERIFIERS


def _verification_ref(candidate, reproduction, verification):
    for mapping in (reproduction, verification, candidate):
        if not isinstance(mapping, dict):
            continue
        for key in ('evidenceRef', 'verificationRef', 'replayRef', 'ref'):
            value = _text(mapping.get(key))
            if value is not None:
                return value
    return None


def _cross_round_ok(result):
    """Cross-round impact needs >=2 observations; a bare ``crossRounds`` flag
    or a single round is not proof."""
    for key in ('rounds', 'observations', 'crossRoundObservations',
                'episodes', 'recurrences'):
        value = result.get(key)
        if isinstance(value, (list, tuple)) and len(value) >= 2:
            return True
        if isinstance(value, (int, float)) and not isinstance(value, bool) \
                and value >= 2:
            return True
    return False


def _attribution_groups():
    return (
        ('normal_pause', ('normalPause', 'normal_pause', 'pause')),
        ('permission', ('permission', 'permissionDenied',
                        'permission_denied', 'authzDenied')),
        ('quota', ('quota', 'quotaLimit', 'quotaExceeded', 'rateLimit',
                   'budgetExceeded')),
    )


def _explicit_false_flags(mapping):
    """Every named cause group must carry at least one explicit ``False`` and
    no ``True``/null value; returns the failed group names."""
    failed = []
    for reason, names in _attribution_groups():
        values = [mapping[name] for name in names if name in mapping]
        if not values or any(value is not False for value in values):
            failed.append(reason)
    return failed


def _trusted_replay(candidate, verifier, *, fingerprint=None, repo_id=None,
                    evidence_version=None):
    """Resolve the candidate's replay ref through the injected trusted
    verifier. Candidate-side booleans are claims; only the verifier's answer
    binds detector version, baseline, isolation, control, cross-round
    observations, attribution, exclusion flags, the fault identity the
    replay belongs to and the evidence version it verified."""
    reproduction = _mapping(candidate, 'baselineReproduction', 'reproduction',
                            'baselineReplay', 'replay')
    if reproduction is None:
        return False, ['baseline_reproduction_missing']
    reasons = []
    baseline = _reproduction_baseline(reproduction)
    if not baseline:
        reasons.append('baseline_sha_missing')
    verification = _mapping(candidate, 'verification', 'trustedVerification',
                            'verifier', 'validation')
    ref = _verification_ref(candidate, reproduction, verification)
    if ref is None:
        reasons.append('verification_ref_missing')
    if verifier is None:
        reasons.append('trusted_verifier_missing')
        return False, reasons
    if ref is None:
        return False, reasons
    try:
        result = verifier(ref)
    except Exception:
        result = None
    if not isinstance(result, dict):
        reasons.append('verification_unavailable')
        return False, reasons

    verifier_name = _text(result.get('verifier') or result.get('name')
                          or result.get('verifierName'))
    if verifier_name not in TRUSTED_VERIFIERS:
        reasons.append('verifier_untrusted')

    detector = result.get('detector')
    detector_name = _text(result.get('detectorName')
                          or (detector if isinstance(detector, str) else None)
                          or (detector.get('name')
                              if isinstance(detector, dict) else None))
    detector_version = _text(
        result.get('detectorVersion') or result.get('detector_version')
        or (detector.get('version') if isinstance(detector, dict) else None))
    candidate_name, candidate_version, _status = _detector_identity(candidate)
    if candidate_name is None or detector_name != candidate_name \
            or detector_version != candidate_version:
        reasons.append('detector_binding_mismatch')

    if _reproduction_baseline(result) != baseline:
        reasons.append('verifier_baseline_mismatch')

    # The replay must name the fault it verified: either the candidate's
    # stable fingerprint, or the trusted repo plus a fault/event identity
    # the candidate actually carries. A valid replay produced for a
    # different fault cannot be re-bound to this PASS.
    bound = _text(result.get('fingerprint') or result.get('faultFingerprint')
                  or result.get('faultDigest'))
    if bound is not None:
        if fingerprint is None or bound != fingerprint:
            reasons.append('replay_fault_mismatch')
    else:
        result_repo = _repo_identity(result.get('repo'))
        identity = _text(result.get('identity') or result.get('faultId')
                         or result.get('faultIdentity')
                         or result.get('eventKey'))
        known = {value for value in (fingerprint,) if value}
        for item in [candidate] + list(_candidates_of(candidate)):
            if isinstance(item, dict):
                for key in ('eventKey', 'faultId', 'identity', 'fingerprint'):
                    value = _text(item.get(key))
                    if value:
                        known.add(value)
        if result_repo != repo_id or identity is None \
                or identity not in known:
            reasons.append('replay_fault_mismatch')

    result_version = _text(result.get('evidenceVersion')
                           or result.get('evidence_version'))
    expected_version = _text(evidence_version) or _text(
        candidate.get('evidenceVersion')
        if isinstance(candidate, dict) else None)
    if result_version is None:
        reasons.append('replay_evidence_unbound')
    elif expected_version is not None \
            and result_version != expected_version:
        reasons.append('replay_evidence_mismatch')

    reproduced = result.get('reproduced') is True \
        or _text(result.get('status')) in REPRODUCED_STATUSES \
        or _text(result.get('result')) in REPRODUCED_STATUSES
    if not reproduced:
        reasons.append('baseline_reproduction_unverified')
    if result.get('isolated') is not True \
            or result.get('sameBranch') is not True:
        reasons.append('replay_not_isolated')

    control = _mapping(result, 'control', 'normalControl', 'controlCase')
    if control is None:
        reasons.append('control_missing')
    elif not _control_passed(control):
        reasons.append('control_failed')
    elif _reproduction_baseline(control) != baseline:
        reasons.append('control_baseline_mismatch')

    if not _cross_round_ok(result):
        reasons.append('cross_round_unverified')
    attribution = result.get('attribution')
    if not isinstance(attribution, dict) \
            or _explicit_false_flags(attribution):
        reasons.append('attribution_unverified')

    if _model_generated(candidate, reproduction, verification, result):
        if not _approval_ok(candidate, reproduction, verification, result):
            reasons.append('model_test_unapproved')
        if result.get('modelTestIncluded') is not True:
            reasons.append('model_test_unverified')
    return not reasons, reasons


def scheduler_fault_admission(candidate, *, verifier=None, allowed_repos=None,
                              evidence_version=None):
    """Recompute the scheduler-fault evidence chain; never trust ``admitted``.

    ``allowed_repos`` is accepted for compatibility and deliberately ignored:
    the trusted repository set is fixed, so no caller can widen it.
    ``evidence_version`` is the reviewed evidence version the replay must be
    bound to; when omitted the candidate's own ``evidenceVersion`` is used.
    """
    if not isinstance(candidate, dict):
        return {'admitted': False, 'reasons': ['candidate_invalid'],
                'fingerprint': None, 'repo': None}
    reasons = []
    if not _kind_ok(candidate):
        reasons.append('candidate_kind_mismatch')
    parts = _fingerprint_parts(candidate)
    fingerprint = scheduler_fault_fingerprint(candidate)
    if fingerprint is None:
        reasons.append('fingerprint_incomplete')
        reasons.extend('fingerprint_missing_%s' % name
                       for name in parts['missing'])
    elif _text(candidate.get('fingerprint')) \
            and candidate.get('fingerprint') != fingerprint:
        reasons.append('fingerprint_mismatch')
    repo = candidate.get('repo')
    repo_id = _repo_identity(repo)
    if repo_id is None:
        reasons.append('repo_required')
    elif repo_id not in TRUSTED_REPOSITORIES:
        reasons.append('repo_not_allowed')
    for alias in ('targetRepo', 'projectRepo'):
        alias_id = _repo_identity(candidate.get(alias))
        if alias_id is not None and repo_id is not None \
                and alias_id != repo_id:
            reasons.append('repo_alias_mismatch')
    impact_ok, impact_reasons = _persistent_impact(candidate)
    reasons.extend(impact_reasons if not impact_ok else [])
    exclusion_ok, exclusion_reasons = _exclusions(candidate)
    reasons.extend(exclusion_reasons if not exclusion_ok else [])
    detector_ok, detector_reasons = _detector(candidate)
    reasons.extend(detector_reasons if not detector_ok else [])
    replay_ok, replay_reasons = _trusted_replay(
        candidate, verifier, fingerprint=fingerprint, repo_id=repo_id,
        evidence_version=evidence_version)
    reasons.extend(replay_reasons if not replay_ok else [])
    admitted = not reasons
    return {'admitted': admitted, 'reasons': reasons,
            'fingerprint': fingerprint, 'repo': repo_id,
            'component': parts['component'], 'stage': parts['stage'],
            'constraint': parts['constraint'],
            'rootCause': parts['rootCause']}


def _review_json(path):
    try:
        if Path(path).is_symlink() or not Path(path).is_file():
            return None
        return json.loads(Path(path).read_bytes())
    except Exception:
        return None


_SAFE_REVIEW_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}\Z')


def _review_dir(store_dir, fingerprint):
    """The session directory for ``fingerprint``, confined to
    ``<store>/reviews``: the id must be a single safe path segment and the
    fully resolved path must stay inside the resolved reviews root. A
    traversal segment, an unsafe character or a symlink escape is refused —
    never followed."""
    if not isinstance(fingerprint, str) \
            or _SAFE_REVIEW_ID.fullmatch(fingerprint) is None:
        return None
    reviews = Path(store_dir) / 'reviews'
    if reviews.is_symlink():
        return None
    resolved = (reviews / fingerprint).resolve()
    if resolved != reviews.resolve() / fingerprint:
        return None
    return resolved


def _round_verdict(review_dir, number):
    record = _review_json(Path(review_dir) / 'rounds'
                          / ('%04d.json' % number))
    if not isinstance(record, dict):
        return None, None
    verdict = record.get('verdict')
    kind = verdict.get('verdict') if isinstance(verdict, dict) else None
    return kind, record.get('phase')


def _verify_persisted_review(store_dir, pass_record, *, draft_digest,
                             evidence_version, baseline_sha):
    """Re-read the authoritative ReviewSession state; a supplied PASS dict is
    only a pointer and never proof by itself."""
    reasons = []
    if store_dir is None:
        return ['review_store_required']
    if not (isinstance(pass_record, dict)
            and pass_record.get('verdict') == 'PASS'):
        return ['review_pass_invalid']
    fingerprint = _text(pass_record.get('reviewFingerprint'))
    if fingerprint is None:
        return ['review_session_missing']
    review_dir = _review_dir(store_dir, fingerprint)
    if review_dir is None:
        return ['review_fingerprint_invalid']
    state = _review_json(review_dir / 'state.json')
    if not isinstance(state, dict):
        return ['review_session_missing']
    if state.get('fingerprint') != fingerprint:
        reasons.append('review_session_mismatch')
    if state.get('status') != 'passed':
        reasons.append('review_session_not_passed')
    drafter = _text(state.get('drafter'))
    reviewer = _text(state.get('reviewer'))
    if not drafter or not reviewer or drafter == reviewer:
        reasons.append('review_reviewer_not_independent')
    if _text(pass_record.get('reviewer')) != reviewer:
        reasons.append('review_reviewer_mismatch')
    persisted = state.get('passRecord')
    if not isinstance(persisted, dict) or persisted.get('verdict') != 'PASS':
        reasons.append('review_pass_not_persisted')
        persisted = {}
    for key, label, expected in (
            ('draftDigest', 'draft_digest', draft_digest),
            ('evidenceVersion', 'evidence_version', evidence_version),
            ('baselineSha', 'baseline_sha', baseline_sha)):
        if expected is None or not _text(expected):
            reasons.append('review_%s_missing' % label)
        elif persisted.get(key) != expected \
                or pass_record.get(key) != expected:
            reasons.append('review_pass_%s_mismatch' % label)
    if persisted.get('reviewer') != reviewer \
            or pass_record.get('reviewer') != reviewer:
        reasons.append('review_reviewer_mismatch')
    if persisted.get('revision') is not None \
            and pass_record.get('revision') != persisted.get('revision'):
        reasons.append('review_revision_mismatch')

    try:
        revision = int(persisted.get('revision', state.get('revision', 0)))
    except (TypeError, ValueError):
        revision = 0
    rounds = {entry.get('round'): entry for entry in state.get('rounds') or []
              if isinstance(entry, dict)}
    for number, phase in ((revision * 2 + 1, 'round1'),
                          (revision * 2 + 2, 'round2')):
        entry = rounds.get(number)
        kind, file_phase = _round_verdict(review_dir, number)
        if not isinstance(entry, dict) or entry.get('phase') != phase \
                or entry.get('verdict') != 'PASS' \
                or file_phase != phase or kind != 'PASS':
            reasons.append('review_%s_missing' % phase)
    return reasons


def verify_review_pass(store_dir, pass_record, *, draft_digest,
                       evidence_version, baseline_sha):
    """Public re-verification of a persisted two-round review PASS (#569).

    Returns the list of failure reasons; an empty list means the persisted
    ReviewSession still proves a PASS bound to the exact draft digest,
    evidence version and baseline. The triage-permit issuer uses this so a
    supplied PASS dict is never trusted by itself.
    """
    return _verify_persisted_review(
        store_dir, pass_record, draft_digest=draft_digest,
        evidence_version=evidence_version, baseline_sha=baseline_sha)


def _scheduler_public_findings(public, body):
    findings = draft.scan_sensitive({'title': public.get('title'),
                                     'body': body})
    texts = [body, str(public.get('title') or '')]
    for name, pattern in SCHEDULER_PUBLIC_PATTERNS:
        for text in texts:
            for match in pattern.finditer(text):
                findings.append({'pattern': name,
                                 'excerpt': match.group(0)[:80]})
    return findings


def verify_scheduler_draft(draft_document):
    """Canonical safe outbound text: ``bodyMarkdown`` must be the exact
    function of ``publicPayload`` the reviewer saw, with no private handles
    or markup injection. A recomputed digest over swapped bytes fails here."""
    require(isinstance(draft_document, dict), 'draft_required')
    draft.verify_draft(draft_document)
    public = draft_document.get('publicPayload')
    require(isinstance(public, dict), 'draft_payload_required')
    require(set(public) == set(draft.PUBLIC_FIELDS), 'draft_payload_fields')
    require(isinstance(public.get('title'), str) and public['title'].strip(),
            'draft_title_required')
    require(isinstance(public.get('impact'), str)
            and public['impact'].strip(), 'draft_impact_required')
    for key, code in (('reproSteps', 'draft_repro_required'),
                      ('acceptance', 'draft_acceptance_required')):
        value = public.get(key)
        require(isinstance(value, list) and value
                and all(isinstance(item, str) and item.strip()
                        for item in value), code)
    for key, code in (('expected', 'draft_expected_required'),
                      ('actual', 'draft_actual_required')):
        require(isinstance(public.get(key), str) and public[key].strip(), code)
    body = draft_document.get('bodyMarkdown')
    require(isinstance(body, str) and body == draft.body_markdown(public),
            'draft_body_not_canonical')
    findings = _scheduler_public_findings(public, body)
    require(not findings, 'draft_sensitive_content', findings)
    return True


def scheduler_fault_publish_gate(*, candidate, pass_record=None,
                                 draft_digest=None, evidence_version=None,
                                 baseline_sha=None, draft_document=None,
                                 authorization=None, review_store_dir=None,
                                 verifier=None, allowed_repos=None):
    """The publish-entry verdict: admission + trusted replay + canonical
    draft + persisted two-round review + repo/authorization binding."""
    admission = scheduler_fault_admission(
        candidate, verifier=verifier, allowed_repos=allowed_repos,
        evidence_version=evidence_version)
    reasons = list(admission.get('reasons') or [])
    if not admission.get('admitted'):
        reasons.append('admission_not_admitted')
    repo = admission.get('repo')

    if draft_document is None:
        reasons.append('draft_document_missing')
        document_digest = None
    else:
        document_digest = _text((draft_document or {}).get('draftDigest'))
        try:
            verify_scheduler_draft(draft_document)
        except lifecycle.LifecycleError as error:
            reasons.append(error.code)
    draft_digest = _text(draft_digest) or document_digest
    evidence_version = _text(evidence_version)
    baseline_sha = _text(baseline_sha)
    if draft_digest is None:
        reasons.append('draft_digest_missing')
    if evidence_version is None:
        reasons.append('evidence_version_missing')
    if baseline_sha is None:
        reasons.append('baseline_sha_missing')

    reproduction = _mapping(candidate, 'baselineReproduction', 'reproduction',
                            'baselineReplay', 'replay') \
        if isinstance(candidate, dict) else None
    repro_baseline = _reproduction_baseline(reproduction) \
        if reproduction else None
    if baseline_sha and repro_baseline and baseline_sha != repro_baseline:
        reasons.append('baseline_mismatch')

    if authorization is not None:
        if not isinstance(authorization, dict):
            reasons.append('authorization_invalid')
        else:
            auth_repo = _repo_identity(authorization.get('repo'))
            if repo is None or auth_repo != repo:
                reasons.append('authorization_repo_mismatch')

    if pass_record is None:
        reasons.append('review_pass_missing')
    else:
        reasons.extend(_verify_persisted_review(
            review_store_dir, pass_record, draft_digest=draft_digest,
            evidence_version=evidence_version, baseline_sha=baseline_sha))
    return {'publishable': not reasons, 'reasons': reasons,
            'fingerprint': admission.get('fingerprint'), 'repo': repo,
            'admission': admission}


def evaluate_gates(*, candidate, pass_record=None, draft_digest=None,
                   evidence_version=None, baseline_sha=None,
                   draft_document=None, authorization=None,
                   review_store_dir=None, verifier=None, allowed_repos=None):
    """Single recompute point for the offline report and the publish entry."""
    return scheduler_fault_publish_gate(
        candidate=candidate, pass_record=pass_record,
        draft_digest=draft_digest, evidence_version=evidence_version,
        baseline_sha=baseline_sha, draft_document=draft_document,
        authorization=authorization, review_store_dir=review_store_dir,
        verifier=verifier, allowed_repos=allowed_repos)


def scheduler_fault_gate(*, candidate, pass_record=None, draft_digest=None,
                         evidence_version=None, baseline_sha=None,
                         draft_document=None, authorization=None,
                         review_store_dir=None, verifier=None,
                         allowed_repos=None):
    """Publish-entry gate named by the issue contract (#568)."""
    return scheduler_fault_publish_gate(
        candidate=candidate, pass_record=pass_record,
        draft_digest=draft_digest, evidence_version=evidence_version,
        baseline_sha=baseline_sha, draft_document=draft_document,
        authorization=authorization, review_store_dir=review_store_dir,
        verifier=verifier, allowed_repos=allowed_repos)


class SchedulerFaultRefused(Exception):
    """A pre-publish scheduler-fault gate refused; ``reasons`` lists all."""

    def __init__(self, reasons):
        self.reasons = list(reasons)
        super().__init__('scheduler_fault_gate_refused: %s'
                         % ','.join(self.reasons))


class SchedulerFaultPublisher(publish.Publisher):
    """Shared publisher with the scheduler-fault gate bound at construction.

    Admission and the canonical fingerprint are recomputed here, never
    trusted from the caller: a spoofed ``admission.admitted`` or a
    fingerprint that does not match repo/component/stage/constraint/root
    cause is overwritten or refused before the shared pipeline sees it.
    """

    def __init__(self, state_dir, *, verifier=None, allowed_repos=None,
                 registry_store=None, clock=None):
        self._allowed_repos = allowed_repos
        self._verifier = verifier
        super().__init__(state_dir, registry_store=registry_store,
                         clock=clock, scheduler_fault_gate=self._gate_check)

    def _gate_check(self, *, candidate, draft_document, pass_record,
                    evidence_version, baseline_sha, authorization=None,
                    review_store_dir=None, **_ignored):
        gate = scheduler_fault_gate(
            candidate=candidate, pass_record=pass_record,
            draft_digest=(draft_document or {}).get('draftDigest'),
            evidence_version=evidence_version, baseline_sha=baseline_sha,
            draft_document=draft_document, authorization=authorization,
            review_store_dir=self.state_dir, verifier=self._verifier,
            allowed_repos=self._allowed_repos)
        gate['fingerprint'] = candidate.get('fingerprint') \
            if isinstance(candidate, dict) else None
        return gate

    def publish(self, *, candidate, draft_document, pass_record,
                authorization, adapter, evidence_version, baseline_sha,
                kind=KIND):
        require(kind == KIND, 'intent_kind', kind)
        merged = dict(candidate) if isinstance(candidate, dict) else {}
        admission = scheduler_fault_admission(
            merged, verifier=self._verifier,
            allowed_repos=self._allowed_repos,
            evidence_version=evidence_version)
        merged['admission'] = admission
        fingerprint = admission.get('fingerprint')
        if fingerprint:
            merged['fingerprint'] = fingerprint
        merged.setdefault('kind', KIND)
        root_cause = _pick(merged, 'rootCause', 'normalizedRootCause',
                           'mechanism', 'signature', 'classification')
        if root_cause:
            merged.setdefault('mechanism', normalize_root_cause(root_cause)
                              or root_cause)
        parts = _fingerprint_parts(merged)
        if parts.get('component'):
            merged.setdefault('location', 'scheduler/%s' % parts['component'])
        if parts.get('constraint'):
            merged.setdefault('signature', parts['constraint'])
        return super().publish(candidate=merged, draft_document=draft_document,
                               pass_record=pass_record,
                               authorization=authorization, adapter=adapter,
                               evidence_version=evidence_version,
                               baseline_sha=baseline_sha, kind=KIND)


def gate_and_publish(*, candidate, draft_document, pass_record,
                     authorization, adapter, evidence_version, baseline_sha,
                     state_dir, publisher=None, verifier=None,
                     allowed_repos=None):
    """Evaluate the scheduler-fault gates for a clear refusal, then publish."""
    gate = evaluate_gates(
        candidate=candidate, pass_record=pass_record,
        draft_digest=(draft_document or {}).get('draftDigest'),
        evidence_version=evidence_version, baseline_sha=baseline_sha,
        draft_document=draft_document, authorization=authorization,
        review_store_dir=state_dir, verifier=verifier,
        allowed_repos=allowed_repos)
    if not gate['publishable']:
        raise SchedulerFaultRefused(gate['reasons'])
    owner = publisher or SchedulerFaultPublisher(
        state_dir, verifier=verifier, allowed_repos=allowed_repos)
    return owner.publish(candidate=candidate, draft_document=draft_document,
                         pass_record=pass_record, authorization=authorization,
                         adapter=adapter, evidence_version=evidence_version,
                         baseline_sha=baseline_sha, kind=KIND)


def candidate_from_fault_event(event, *, repo, detector_version='1',
                               persistent_impact=None, exclusions=None,
                               baseline_reproduction=None, control=None,
                               verification=None, evidence_refs=None,
                               public=None):
    """Project one watchdog ``fault_events`` row into a publish candidate.

    The Deep Agent diagnosis is *not* an input here: only the deterministic
    event fields plus separately supplied trusted replay/control evidence can
    satisfy the gate. Missing impact/exclusion/replay evidence stays missing
    so admission fails closed.
    """
    require(isinstance(event, dict), 'fault_event_required')
    event_repo = _repo_identity(event.get('repo'))
    repo_id = _repo_identity(repo)
    require(event_repo is not None and repo_id is not None
            and event_repo == repo_id, 'fault_event_repo_mismatch')
    signal = _text(event.get('signal')) or 'scheduler_fault'
    stage = _text(event.get('stage')) or signal
    reason = _text(event.get('reason')) or signal
    domain = _text(event.get('domain')) or 'scheduler'
    candidate = {
        'kind': KIND,
        'repo': repo,
        'component': 'scheduler/%s' % domain,
        'stage': stage,
        'constraint': reason,
        'rootCause': 'scheduler_%s' % _norm_token(signal),
        'mechanism': 'scheduler_%s' % _norm_token(signal),
        'location': 'scheduler/%s' % _norm_token(domain),
        'signature': _norm_token(reason) or signal,
        'detector': {'name': 'auto_evolve_watchdog',
                     'version': detector_version,
                     'status': 'hit'},
        'persistentImpact': persistent_impact or {
            'crossRounds': False, 'hitCount': event.get('hit_count'),
            'firstSeenAt': event.get('first_seen_at'),
            'lastSeenAt': event.get('last_seen_at'),
            'episode': event.get('episode')},
        'evidenceRefs': list(evidence_refs or []),
        'candidates': [{
            'kind': KIND,
            'eventKey': event.get('event_key'),
            'signal': signal,
            'stage': stage,
            'reason': reason,
            'object': event.get('object'),
            'state': event.get('state'),
            'hitCount': event.get('hit_count'),
            'evidenceRefs': list(evidence_refs or []),
        }],
    }
    if exclusions is not None:
        candidate['exclusions'] = exclusions
    if baseline_reproduction is not None:
        candidate['baselineReproduction'] = baseline_reproduction
    if control is not None:
        candidate['control'] = control
    if verification is not None:
        candidate['verification'] = verification
    if isinstance(public, dict):
        for key in ('title', 'impact', 'reproSteps', 'reproductionSteps',
                    'expected', 'actual', 'acceptance'):
            if key in public:
                candidate[key] = public[key]
    fingerprint = scheduler_fault_fingerprint(candidate)
    if fingerprint:
        candidate['fingerprint'] = fingerprint
    return candidate


# ---------------------------------------------------------------------------
# Review bundles: round 1 raw evidence only; round 2 adds draft + versions.
# ---------------------------------------------------------------------------

def _nested_banned_key(value, path):
    """First draft/diagnosis/reviewer-side key found at any depth."""
    if isinstance(value, dict):
        for key, item in value.items():
            lowered = str(key).lower()
            if any(banned in lowered
                   for banned in SCHEDULER_ROUND1_NESTED_BANNED):
                return '%s.%s' % (path, key)
            found = _nested_banned_key(item, '%s.%s' % (path, key))
            if found:
                return found
    elif isinstance(value, list):
        for index, item in enumerate(value):
            found = _nested_banned_key(item, '%s[%d]' % (path, index))
            if found:
                return found
    return None


def _assert_scheduler_round1(bundle):
    extra = sorted(set(bundle) - SCHEDULER_ROUND1_KEYS)
    require(not extra, 'review_round1_leak',
            ['bundle.%s' % key for key in extra])
    for index, item in enumerate(bundle.get('evidence') or []):
        if not isinstance(item, dict):
            continue
        extra_item = sorted(set(item) - SCHEDULER_ROUND1_ITEM_KEYS)
        require(not extra_item, 'review_round1_leak',
                ['evidence.%s' % key for key in extra_item])
        banned = _nested_banned_key(
            item.get('snapshot'), 'evidence[%d].snapshot' % index)
        require(banned is None, 'review_round1_leak', [banned])
    review.assert_round1_isolated(bundle)


def round1_bundle(*, task_requirement, evidence):
    """Round-1 bundle: requirement + verifiable evidence refs, nothing else.

    Stricter than the shared guard: only the four bundle keys and the four
    evidence-item keys are legal, so a ``deepAgentConclusion`` or a nested
    ``metadata.draft`` cannot hide outside the forbidden-name list.
    """
    bundle = {'taskRequirement': task_requirement, 'evidence': evidence,
              'reviewerPromptVersion': PROMPT_VERSION,
              'prompt': SCHEDULER_FAULT_REVIEWER_PROMPT_V1}
    _assert_scheduler_round1(bundle)
    return bundle


def round2_bundle(*, round1_verdict, draft_document, candidate,
                  verification=None, fix_records=None, evidence_version=None,
                  baseline_sha=None):
    """Round-2 bundle: draft + scheduler-fault verification + versions."""
    return {'round1Verdict': round1_verdict,
            'draft': (draft_document or {}).get('publicPayload'),
            'draftDigest': (draft_document or {}).get('draftDigest'),
            'candidate': candidate, 'verification': verification,
            'fixRecords': fix_records or [],
            'evidenceVersion': evidence_version,
            'baselineSha': baseline_sha,
            'reviewerPromptVersion': PROMPT_VERSION}


def run_two_round_review(store_dir, *, fingerprint, drafter, reviewer,
                         task_requirement, evidence, resolver=None,
                         clock=None, reviewer_fn=None):
    """Convenience wrapper over the shared ReviewSession."""
    session = review.ReviewSession(store_dir, fingerprint, drafter=drafter,
                                   reviewer=reviewer, resolver=resolver,
                                   clock=clock)
    session.bind_reviewer(reviewer_fn)
    bundle = round1_bundle(task_requirement=task_requirement,
                           evidence=evidence)
    outcome = session.round1(bundle)
    return session, outcome
