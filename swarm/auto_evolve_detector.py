"""Versioned failure-pattern detectors for AE-13.

A detector replays one :mod:`auto_evolve_trace` document and answers
``hit`` / ``miss`` / ``insufficient_evidence`` with the rule version, the
events it relied on and its rationale. Detection runs on
:func:`auto_evolve_trace.unlabeled` — outcome labels are stripped before the
detector sees anything, so a hit can never be reverse-engineered from "the
task already failed".

A hit is an internal lead only. It never triggers publication, never becomes
a rule by itself, and ``insufficient_evidence`` is a first-class answer, not
a soft miss.
"""

import copy

import auto_evolve_trace as trace

DETECTOR_SCHEMA_VERSION = 1

STARTUP_DELIVERY = 'startup_delivery'
QUOTA_ADMISSION = 'quota_admission'

# Mechanism names are the stable vocabulary fingerprints are built from; they
# name the verified failure mechanism, never the detector that found it.
MECHANISMS = frozenset({
    'launch_command_ineffective',      # startup script lost the task
    'task_delivery_unconfirmed',       # delivered but no turn observed
    'status_reporting_gap',            # delivered, status evidence missing
    'delivery_evidence_missing',
    'quota_below_reserve',             # quota genuinely insufficient
    'stale_activity_evidence',         # activity evidence too old/unattributed
    'quota_evidence_missing',
})

_RESULTS = frozenset({'hit', 'miss', 'insufficient_evidence'})


def require(condition, code, detail=None):
    if not condition:
        raise trace.lifecycle.LifecycleError(code, detail)


# Mechanism signatures are the stable, detector-independent identity of a
# verified root cause: the fingerprint digest covers mechanism + location +
# signature, so two analyzers reporting the same mechanism collide while two
# different mechanisms under one detector stay apart.
MECHANISM_SIGNATURES = {
    'launch_command_ineffective': 'agent-not-running',
    'task_delivery_unconfirmed': 'no-turn-observed',
    'status_reporting_gap': 'status-unavailable',
    'delivery_evidence_missing': 'no-delivery-event',
    'quota_below_reserve': 'window-below-reserve',
    'stale_activity_evidence': 'stale-or-unattributed-evidence',
    'quota_evidence_missing': 'no-pool-snapshot',
}


def _result(detector, version, status, mechanism=None, evidence=None,
            rationale=None, gaps=None):
    require(status in _RESULTS, 'detector_result_invalid', status)
    signature = MECHANISM_SIGNATURES.get(mechanism) if mechanism else None
    return {
        'detector': detector,
        'detectorVersion': version,
        'status': status,
        'mechanism': mechanism,
        'signature': signature,
        'evidence': evidence or [],
        'rationale': rationale,
        'gaps': gaps or [],
    }


def _steps(trace_doc, kind=None, attempt_id=None):
    for attempt in trace_doc.get('attempts') or []:
        if attempt_id is not None and attempt.get('attemptId') != attempt_id:
            continue
        for step in attempt.get('steps') or []:
            if kind is None or step.get('kind') == kind:
                yield attempt, step


def _evidence(attempt, step, note=None):
    row = {'attemptId': attempt.get('attemptId'), 'seq': step.get('seq'),
           'kind': step.get('kind')}
    if note:
        row['note'] = note
    return row


# ---------------------------------------------------------------------------
# startup_delivery.v1 — "did the launch actually hand the task to an Agent?"
#
# Distinguishes the two cases the issue calls out:
#   * launch_command_ineffective  — the startup path never ran the task
#     (wrapper/shell failure, agent process absent);
#   * status_reporting_gap / task_delivery_unconfirmed — the workspace and
#     agent exist but turn/delivery evidence is missing or never observed.
# ---------------------------------------------------------------------------

def _detect_startup_delivery(document):
    version = 'v1'
    deliveries = list(_steps(document, 'delivery'))
    worktrees = list(_steps(document, 'worktree'))
    if not deliveries:
        gaps = [] if worktrees else ['delivery_event_missing']
        return _result(STARTUP_DELIVERY, version, 'insufficient_evidence',
                       mechanism='delivery_evidence_missing',
                       evidence=[_evidence(a, s) for a, s in worktrees],
                       rationale='no delivery event recorded; cannot tell a '
                                 'lost launch from a missing report',
                       gaps=gaps)
    hits = []
    for attempt, step in deliveries:
        detail = step.get('detail') or {}
        verdict = detail.get('verdict')
        reason = detail.get('reason')
        evidence = detail.get('evidence') or {}
        nested = evidence.get('reason') if isinstance(evidence, dict) else None
        reason = reason or nested
        if verdict == 'development_started':
            continue
        mechanism = {
            'agent-not-running': 'launch_command_ineffective',
            'no-turn-observed': 'task_delivery_unconfirmed',
            'status-unavailable': 'status_reporting_gap',
        }.get(reason)
        if mechanism is None:
            mechanism = ('task_delivery_unconfirmed'
                         if worktrees else 'delivery_evidence_missing')
        hits.append(_result(
            STARTUP_DELIVERY, version, 'hit', mechanism=mechanism,
            evidence=[_evidence(attempt, step, 'verdict=%s reason=%s'
                                % (verdict, reason))],
            rationale='delivery verdict %r with reason %r maps to %s'
                      % (verdict, reason, mechanism)))
    if hits:
        # One result per trace: the first hit carries the mechanism; the rest
        # are listed as additional evidence on the same finding.
        first = hits[0]
        first['evidence'].extend(row for hit in hits[1:] for row in hit['evidence'])
        first['rationale'] += ' (%d delivery events)' % len(hits)
        return first
    return _result(STARTUP_DELIVERY, version, 'miss',
                   rationale='every recorded delivery reached '
                             'development_started')


# ---------------------------------------------------------------------------
# quota_admission.v1 — "was admission denied by real scarcity or by stale
# activity evidence?"
#
# Reads the normalized pool snapshots the ledger recorded at attempt open/close.
# A genuine shortage needs a fresh, attributed snapshot whose remaining window
# budget is below reserve+buffer; anything else is an evidence problem.
# ---------------------------------------------------------------------------

def _snapshot_rows(document):
    for attempt, step in _steps(document, 'snapshot'):
        snapshot = (step.get('detail') or {}).get('snapshot')
        if isinstance(snapshot, dict):
            yield attempt, step, snapshot


def _window_rows(snapshot):
    windows = snapshot.get('windows')
    if isinstance(windows, list) and windows:
        return windows
    # Fixture traces may carry the raw host shape instead of the normalized
    # one; normalize_snapshot accepts both.
    import auto_evolve_lifecycle as lifecycle
    normalized = lifecycle.normalize_snapshot(snapshot)
    return (normalized or {}).get('windows') or []


def _detect_quota_admission(document, at=None):
    version = 'v1'
    rows = list(_snapshot_rows(document))
    if not rows:
        return _result(QUOTA_ADMISSION, version, 'insufficient_evidence',
                       mechanism='quota_evidence_missing',
                       rationale='no pool snapshot recorded; admission cannot '
                                 'be classified')
    hits = []
    saw_healthy = False
    for attempt, step, snapshot in rows:
        evidence = [_evidence(attempt, step, 'phase=%s' % (
            (step.get('detail') or {}).get('phase')))]
        stale = snapshot.get('isStale')
        observed = snapshot.get('observedAt')
        attributed = snapshot.get('observationIsAttributed')
        in_flight = snapshot.get('activeInFlight')
        reasons = []
        if stale is not False:
            reasons.append('isStale=%r' % stale)
        if not isinstance(observed, (int, float)) or isinstance(observed, bool):
            reasons.append('observedAt_missing')
        elif at is not None and observed < at - 5 * 60 * 1000:
            reasons.append('observedAt_expired')
        if attributed is not True:
            reasons.append('observationIsAttributed=%r' % attributed)
        if not isinstance(in_flight, (int, float)) or in_flight != 0:
            reasons.append('activeInFlight=%r' % in_flight)
        if reasons:
            hits.append(_result(
                QUOTA_ADMISSION, version, 'hit',
                mechanism='stale_activity_evidence', evidence=evidence,
                rationale='pool snapshot cannot prove current headroom: %s'
                          % ','.join(reasons)))
            continue
        # Fresh and attributed: does any required window actually fall below
        # reserve + buffer? 30% reserve + per-window buffer mirrors the
        # scheduler's pilot defaults; the detector reports, never decides.
        short = []
        usable = 0
        for window in _window_rows(snapshot):
            used = window.get('usedPercent')
            minutes = window.get('windowMinutes')
            if not isinstance(used, (int, float)) or isinstance(used, bool):
                continue
            usable += 1
            buffer = 15 if minutes == 300 else (5 if minutes == 10080 else 0)
            if 100 - used < 30 + buffer:
                short.append({'windowMinutes': minutes,
                              'remainingPercent': 100 - used,
                              'requiredPercent': 30 + buffer})
        if short:
            hits.append(_result(
                QUOTA_ADMISSION, version, 'hit',
                mechanism='quota_below_reserve', evidence=evidence,
                rationale='fresh attributed snapshot shows %d window(s) below '
                          'reserve+buffer' % len(short)))
        elif usable:
            saw_healthy = True
    if hits:
        first = hits[0]
        first['evidence'].extend(row for hit in hits[1:] for row in hit['evidence'])
        first['rationale'] += ' (%d snapshots)' % len(hits)
        return first
    if saw_healthy:
        return _result(QUOTA_ADMISSION, version, 'miss',
                       rationale='fresh snapshots show admission headroom')
    return _result(QUOTA_ADMISSION, version, 'insufficient_evidence',
                   mechanism='quota_evidence_missing',
                   rationale='snapshots exist but carry no usable windows')


_DETECTORS = {
    STARTUP_DELIVERY: (_detect_startup_delivery, 'startup_delivery.v1'),
    QUOTA_ADMISSION: (_detect_quota_admission, 'quota_admission.v1'),
}


def detector_versions():
    return {name: version for name, (_, version) in _DETECTORS.items()}


def detect(detector_id, trace_document, *, at=None):
    """Run one detector on the unlabeled view of a trace.

    ``at`` is the analysis clock (epoch ms) used only for snapshot freshness;
    it defaults to the newest step timestamp so replay is deterministic.
    """
    require(detector_id in _DETECTORS, 'unknown_detector', detector_id)
    require(isinstance(trace_document, dict)
            and trace_document.get('schemaVersion') == trace.TRACE_SCHEMA_VERSION,
            'trace_schema_version')
    view = trace.unlabeled(trace_document)
    if at is None:
        stamps = [step.get('at') for attempt in view.get('attempts') or []
                  for step in attempt.get('steps') or []
                  if isinstance(step.get('at'), (int, float))]
        at = max(stamps) if stamps else None
    function, version = _DETECTORS[detector_id]
    if detector_id == QUOTA_ADMISSION:
        return function(view, at=at)
    return function(view)


def detect_all(trace_document, detector_ids=None, *, at=None):
    ids = list(detector_ids) if detector_ids else sorted(_DETECTORS)
    return {detector_id: detect(detector_id, trace_document, at=at)
            for detector_id in ids}


def strip_for_detection(trace_document):
    """Public helper for callers assembling detector input."""
    return copy.deepcopy(trace.unlabeled(trace_document))
