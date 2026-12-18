"""Deterministic avoidable-overhead detectors for AE-16 (issue #335, §2).

Two versioned detectors replay the *unlabeled* trace view, exactly like the
AE-13 failure detectors:

* ``duplicate_read.v1`` — same normalized path, same read range, same content
  digest, no write between, inside one attempt. Segmented reads (different
  ranges), post-change re-reads and declared forced re-verification are
  excluded. When the digest or the write coverage is incomplete the group is
  reported as ``pending_verification`` — counts are shown, no candidate.
* ``no_progress_poll.v1`` — K or more consecutive same-kind queries on the
  same object whose status/progress digest never changed. ``K`` is a
  versioned policy parameter; unset, the detector reports counts only.
  Heartbeats, required-cadence checks and declared normal waits are excluded
  via step ``detail.polling`` flags. A hit is a *pattern*, not yet an
  avoidable cost: counting it as avoidable additionally requires the
  response-deadline proof the issue demands, carried as
  ``detail.deadlineProof`` on the polling steps or ``proof`` on the policy.

A hit is an internal lead only — it never publishes, never becomes a rule by
itself, and ``insufficient_evidence`` / ``pending_verification`` are
first-class answers.
"""

import copy

import auto_evolve_efficiency as efficiency
import auto_evolve_lifecycle as lifecycle
import auto_evolve_trace as trace

DETECT_SCHEMA_VERSION = 1

DUPLICATE_READ = 'duplicate_read'
NO_PROGRESS_POLL = 'no_progress_poll'

RESULT_STATUSES = frozenset({
    'hit', 'miss', 'insufficient_evidence', 'pending_verification', 'observed',
})

# Mechanism names are the stable vocabulary fingerprints are built from.
MECHANISMS = {
    DUPLICATE_READ: 'repeated_identical_read',
    NO_PROGRESS_POLL: 'no_progress_polling',
}
MECHANISM_SIGNATURES = {
    'repeated_identical_read': 'same-scope-same-digest-no-write',
    'no_progress_polling': 'unchanged-progress-k-consecutive',
}

# detail.canonicalKind values that count as a write for the "no write
# between" rule; 'edit' is the taxonomy's mutation kind.
WRITE_KINDS = efficiency.WRITE_KINDS


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def _norm_path(path):
    if not isinstance(path, str) or not path:
        return None
    parts = []
    for part in path.replace('\\', '/').split('/'):
        if part in ('', '.'):
            continue
        if part == '..':
            if parts:
                parts.pop()
            continue
        parts.append(part)
    return '/'.join(parts) or None


def _read_key(step):
    """(path, range-selector) identity of a read step, or None."""
    scope = step.get('readScope')
    if not isinstance(scope, dict):
        return None
    path = _norm_path(scope.get('path'))
    if not path:
        return None
    selector = scope.get('selector')
    if selector is None:
        detail = step.get('detail') or {}
        start, end = detail.get('readStart'), detail.get('readEnd')
        if isinstance(start, int) and isinstance(end, int):
            selector = '%d-%d' % (start, end)
        elif isinstance(start, int):
            selector = '%d-' % start
        else:
            selector = 'all'
    return (path, str(selector))


def _is_write(step):
    if step.get('kind') != 'tool':
        return False
    detail = step.get('detail') or {}
    return detail.get('canonicalKind') in WRITE_KINDS


def _is_forced_recheck(step):
    detail = step.get('detail') or {}
    return bool(detail.get('forcedRecheck') or detail.get('requiredRecheck')
                or detail.get('verification'))


def _result(detector, version, status, mechanism=None, candidates=None,
            counts=None, rationale=None, gaps=None):
    require(status in RESULT_STATUSES, 'detector_result_invalid', status)
    signature = MECHANISM_SIGNATURES.get(mechanism) if mechanism else None
    return {
        'detector': detector,
        'detectorVersion': version,
        'status': status,
        'mechanism': mechanism,
        'signature': signature,
        'candidates': candidates or [],
        'counts': counts or {},
        'rationale': rationale,
        'gaps': gaps or [],
    }


def _evidence(attempt, step, note=None):
    row = {'attemptId': attempt.get('attemptId'), 'seq': step.get('seq'),
           'kind': step.get('kind')}
    if note:
        row['note'] = note
    return row


def _detect_duplicate_read(document):
    version = 'v1'
    mechanism = MECHANISMS[DUPLICATE_READ]
    all_candidates = []
    pending = []
    total_reads = 0
    for attempt in document.get('attempts') or []:
        steps = attempt.get('steps') or []
        # Index writes once: any write step between two reads of the same
        # key breaks the "unchanged content" precondition for that pair.
        write_seqs = [step.get('seq') for step in steps if _is_write(step)]
        groups = {}
        for step in steps:
            if step.get('kind') != 'tool':
                continue
            canonical = (step.get('detail') or {}).get('canonicalKind')
            if canonical is not None and canonical != 'read':
                continue
            key = _read_key(step)
            if key is None:
                continue
            total_reads += 1
            groups.setdefault(key, []).append(step)
        for (path, selector), reads in sorted(groups.items()):
            if len(reads) < 2:
                continue
            digests = {step.get('contentDigest') for step in reads}
            excluded = []
            verified = []
            for index, step in enumerate(reads):
                if _is_forced_recheck(step):
                    excluded.append({'seq': step.get('seq'),
                                     'reason': 'forced_recheck'})
                    continue
                # A write anywhere between this read and the previous kept
                # read invalidates the pair (content may have changed).
                prev_kept = [s for s in reads[:index]
                             if not _is_forced_recheck(s)]
                if prev_kept:
                    last = prev_kept[-1]
                    between = [seq for seq in write_seqs
                               if last.get('seq') < seq < step.get('seq')]
                    if between:
                        excluded.append({'seq': step.get('seq'),
                                         'reason': 'write_between',
                                         'writeSeqs': between})
                        continue
                verified.append(step)
            if len(verified) < 2:
                continue
            digest_set = {step.get('contentDigest') for step in verified}
            gaps = []
            if len(digest_set) != 1 or None in digest_set:
                gaps.append('content_digest_missing_or_divergent')
            writes_covered = all(
                (step.get('writes') or {}).get('covered') is True
                for step in verified)
            if not writes_covered:
                gaps.append('write_coverage_incomplete')
            entry = {
                'path': path, 'range': selector,
                'reads': len(verified),
                'firstSeq': verified[0].get('seq'),
                'lastSeq': verified[-1].get('seq'),
                'contentDigest': next(iter(digest_set))
                if len(digest_set) == 1 else None,
                'excluded': excluded,
                'evidence': [_evidence(attempt, step)
                             for step in verified],
            }
            if gaps:
                entry['gaps'] = gaps
                pending.append(entry)
            else:
                all_candidates.append(entry)
    counts = {'readSteps': total_reads,
              'verifiedGroups': len(all_candidates),
              'pendingGroups': len(pending)}
    if all_candidates:
        return _result(DUPLICATE_READ, version, 'hit', mechanism=mechanism,
                       candidates=all_candidates, counts=counts,
                       rationale='%d same-scope same-digest read group(s) '
                                 'with no intervening write'
                                 % len(all_candidates))
    if pending:
        return _result(DUPLICATE_READ, version, 'pending_verification',
                       mechanism=mechanism, candidates=pending, counts=counts,
                       rationale='read repeats found but digest or write '
                                 'coverage is incomplete; counts only',
                       gaps=['content_or_write_evidence_incomplete'])
    if total_reads:
        return _result(DUPLICATE_READ, version, 'miss', counts=counts,
                       rationale='no same-scope same-digest repeat reads')
    return _result(DUPLICATE_READ, version, 'insufficient_evidence',
                   counts=counts,
                   rationale='no read-scoped tool steps recorded',
                   gaps=['read_evidence_missing'])


def _detect_no_progress_poll(document, policy):
    k = (policy or {}).get('k')
    version = 'v1' + (('/k=%s' % k) if isinstance(k, int) and k > 0 else '')
    mechanism = MECHANISMS[NO_PROGRESS_POLL]
    proof = (policy or {}).get('proof')
    hits = []
    observed = []
    for attempt in document.get('attempts') or []:
        steps = attempt.get('steps') or []
        run = []

        def flush():
            if len(run) < 2:
                run.clear()
                return
            first = run[0]
            digests = {step.get('progressDigest') for step in run}
            required = any((step.get('detail') or {}).get('polling', {})
                           .get('required') for step in run)
            normal_wait = any((step.get('detail') or {}).get('polling', {})
                              .get('normalWait') for step in run)
            deadline_proof = proof or any(
                (step.get('detail') or {}).get('deadlineProof')
                for step in run)
            entry = {
                'object': first.get('object'), 'tool': first.get('tool'),
                'queries': len(run),
                'firstSeq': first.get('seq'), 'lastSeq': run[-1].get('seq'),
                'progressDigest': next(iter(digests))
                if len(digests) == 1 else None,
                'unchanged': len(digests) == 1 and None not in digests,
                'requiredCadence': required, 'normalWait': normal_wait,
                'deadlineProof': bool(deadline_proof),
                'evidence': [_evidence(attempt, step) for step in run],
            }
            observed.append(entry)
            run.clear()

        for step in steps:
            detail = step.get('detail') or {}
            polling = detail.get('polling') or {}
            key = (step.get('kind'), step.get('tool'), step.get('object'))
            continues = bool(run) and key == (
                run[-1].get('kind'), run[-1].get('tool'),
                run[-1].get('object')) \
                and step.get('progressDigest') == run[0].get('progressDigest')
            if (step.get('kind') == 'tool' and detail.get('query')
                    and step.get('object') and step.get('tool')
                    and step.get('progressDigest') is not None
                    and not polling.get('breaksSeries')):
                if run and not continues:
                    # Object/tool/status/progress all must match to continue
                    # the series; any change flushes and starts a new run.
                    flush()
                run.append(step)
            else:
                flush()
        flush()

    counts = {'series': len(observed),
              'maxRun': max((row['queries'] for row in observed), default=0)}
    if not isinstance(k, int) or k <= 0:
        # K unset: show the counts, claim nothing.
        return _result(NO_PROGRESS_POLL, version, 'observed',
                       mechanism=mechanism, candidates=observed,
                       counts=counts,
                       rationale='poll policy K unset; counts only, no '
                                 'candidate claimed')
    candidates = []
    pending = []
    for row in observed:
        if row['queries'] < k or not row['unchanged']:
            continue
        if row['requiredCadence'] or row['normalWait']:
            row['excluded'] = 'required_cadence_or_wait'
            continue
        (candidates if row['deadlineProof'] else pending).append(row)
    counts['atThreshold'] = len(candidates) + len(pending)
    if candidates:
        return _result(NO_PROGRESS_POLL, version, 'hit', mechanism=mechanism,
                       candidates=candidates, counts=counts,
                       rationale='%d polling series reached K=%d with unchanged '
                                 'progress and a deadline-reduction proof'
                                 % (len(candidates), k))
    if pending:
        return _result(NO_PROGRESS_POLL, version, 'pending_verification',
                       mechanism=mechanism, candidates=pending, counts=counts,
                       rationale='unchanged polling at K=%d but lowering '
                                 'frequency is not proven safe for the '
                                 'response deadline' % k,
                       gaps=['deadline_reduction_unproven'])
    if observed:
        return _result(NO_PROGRESS_POLL, version, 'miss', counts=counts,
                       rationale='no unchanged polling series reached K=%d'
                                 % k)
    return _result(NO_PROGRESS_POLL, version, 'insufficient_evidence',
                   counts=counts,
                   rationale='no query steps with progress digests recorded',
                   gaps=['poll_evidence_missing'])


_DETECTORS = {
    DUPLICATE_READ: (_detect_duplicate_read, 'duplicate_read.v1'),
    NO_PROGRESS_POLL: (_detect_no_progress_poll, 'no_progress_poll.v1'),
}


def detector_versions():
    return {name: version for name, (_, version) in _DETECTORS.items()}


def detect(detector_id, trace_document, *, policy=None):
    """Run one efficiency detector on the unlabeled view of a trace."""
    require(detector_id in _DETECTORS, 'unknown_detector', detector_id)
    require(isinstance(trace_document, dict)
            and trace_document.get('schemaVersion') == trace.TRACE_SCHEMA_VERSION,
            'trace_schema_version')
    view = trace.unlabeled(trace_document)
    function, _version = _DETECTORS[detector_id]
    if detector_id == NO_PROGRESS_POLL:
        return function(view, policy)
    return function(view)


def detect_all(trace_document, detector_ids=None, *, policy=None):
    ids = list(detector_ids) if detector_ids else sorted(_DETECTORS)
    return {detector_id: detect(detector_id, trace_document, policy=policy)
            for detector_id in ids}


# ---------------------------------------------------------------------------
# Comparable baselines (§2): only tasks agreeing on every declared comparability
# key form a baseline; anything else is listed as incomparable, never pooled.
# ---------------------------------------------------------------------------

COMPARABILITY_KEYS = ('taskType', 'scale', 'model', 'environment',
                      'acceptanceScope')


def _quantile(sorted_values, q):
    if not sorted_values:
        return None
    position = (len(sorted_values) - 1) * q
    low = int(position)
    high = min(low + 1, len(sorted_values) - 1)
    fraction = position - low
    return sorted_values[low] + (sorted_values[high] - sorted_values[low]) * fraction


def build_baseline(rows, *, metric='toolCalls', min_samples=2):
    """Group efficiency analyses into comparable baselines.

    ``rows`` are :func:`auto_evolve_efficiency.analyze` reports (or raw trace
    documents — both expose ``task``). Comparability keys are read from
    ``task`` extra fields; a task missing any key lands in ``incomparable``
    with the missing keys named. Each group reports sample size, distribution
    and outliers (outside 1.5×IQR); groups below ``min_samples`` are
    observations only — no inference about savings.
    """
    groups = {}
    incomparable = []
    for row in rows or []:
        task = row.get('task') if isinstance(row.get('task'), dict) else {}
        dims = row.get('dimensions') or {}
        tools = dims.get('tools') or {}
        time_dim = dims.get('time') or {}
        value = None
        if metric == 'toolCalls':
            value = tools.get('total')
        elif metric == 'executionCumulativeMs':
            value = time_dim.get('executionCumulativeMs')
        elif metric == 'tokensRecorded':
            totals = (dims.get('tokens_cost') or {}).get('totals') or {}
            value = (totals.get('recorded') or 0) + (totals.get('estimated') or 0) \
                or None
        missing = [key for key in COMPARABILITY_KEYS if not task.get(key)]
        if missing:
            incomparable.append({'taskKey': task.get('taskKey'),
                                 'missing': missing})
            continue
        key = tuple(str(task.get(item)) for item in COMPARABILITY_KEYS)
        groups.setdefault(key, []).append(
            {'taskKey': task.get('taskKey'), 'value': value,
             'traceId': row.get('traceId')})
    baselines = []
    for key in sorted(groups):
        entries = groups[key]
        values = sorted(entry['value'] for entry in entries
                        if isinstance(entry['value'], (int, float)))
        q1 = _quantile(values, 0.25)
        q3 = _quantile(values, 0.75)
        iqr = (q3 - q1) if q1 is not None and q3 is not None else None
        outliers = []
        if iqr is not None and iqr > 0:
            low, high = q1 - 1.5 * iqr, q3 + 1.5 * iqr
            outliers = [entry['taskKey'] for entry in entries
                        if isinstance(entry['value'], (int, float))
                        and not (low <= entry['value'] <= high)]
        baselines.append({
            'comparability': dict(zip(COMPARABILITY_KEYS, key)),
            'metric': metric, 'sampleSize': len(entries),
            'measured': len(values),
            'distribution': {'min': values[0] if values else None,
                             'p50': _quantile(values, 0.5),
                             'max': values[-1] if values else None,
                             'mean': (sum(values) / len(values))
                             if values else None},
            'outliers': outliers,
            'sufficient': len(entries) >= min_samples,
            'inference': ('baseline' if len(entries) >= min_samples
                          else 'observation_only'),
        })
    return {'metric': metric, 'minSamples': min_samples,
            'baselines': baselines, 'incomparable': incomparable,
            'status': 'observed' if baselines or incomparable else 'unknown'}
