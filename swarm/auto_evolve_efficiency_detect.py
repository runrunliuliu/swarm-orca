"""Deterministic avoidable-overhead detectors for AE-16 (issue #335, §2).

Two versioned detectors replay the *unlabeled* trace view, exactly like the
AE-13 failure detectors:

* ``duplicate_read.v2`` — same normalized path, same read range, same content
  digest, inside one attempt, segmented at writes that may touch the path:
  an edit ends the old segment and the next read heads a new one, so
  read→edit→read→read still reports the post-edit pair. Writes proven to
  target a different path are ignored for that key; unclear write scopes
  break conservatively. Segmented reads (different ranges), single
  post-change re-reads and declared forced re-verification are excluded.
  When the digest or the write coverage is incomplete the group is reported
  as ``pending_verification`` — counts are shown, no candidate.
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
import re

import auto_evolve_efficiency as efficiency
import auto_evolve_lifecycle as lifecycle
import auto_evolve_trace as trace
from session_records import isolate_entry_text

DETECT_SCHEMA_VERSION = 1

DUPLICATE_READ = 'duplicate_read'
NO_PROGRESS_POLL = 'no_progress_poll'
LARGE_OUTPUT = 'large_output'
LONG_WAIT = 'long_wait_or_sleep'
LONG_SESSION_SPAN = 'long_session_span'

RESULT_STATUSES = frozenset({
    'hit', 'miss', 'insufficient_evidence', 'pending_verification', 'observed',
})

# Mechanism names are the stable vocabulary fingerprints are built from.
MECHANISMS = {
    DUPLICATE_READ: 'repeated_identical_read',
    NO_PROGRESS_POLL: 'no_progress_polling',
    LARGE_OUTPUT: 'large_output_observation',
    LONG_WAIT: 'long_wait_or_sleep_observation',
    LONG_SESSION_SPAN: 'long_session_span_observation',
}
MECHANISM_SIGNATURES = {
    'repeated_identical_read': 'same-scope-same-digest-no-write',
    'no_progress_polling': 'unchanged-progress-k-consecutive',
    'large_output_observation': 'recorded-output-bytes-topk',
    'long_wait_or_sleep_observation': 'wait-evidence-tiers',
    'long_session_span_observation': 'session-span-topk-attributed',
}

# Pure observers (P1): they describe what was recorded and can never return
# 'hit', so they can never become candidates, net-benefit inputs or review
# material — the _candidate_rows hit-gate plus this status contract is the
# hard boundary against accidental issue creation.
OBSERVER_DETECTORS = frozenset({LARGE_OUTPUT, LONG_WAIT, LONG_SESSION_SPAN})

# detail.canonicalKind values that count as a write for the "no write
# between" rule; 'edit' is the taxonomy's mutation kind.
WRITE_KINDS = efficiency.WRITE_KINDS

# Session phase classification (#509): deterministic entry markers only.
# Delivery sessions start with the fixed Task Workbench delivery instruction,
# development sessions start with the frozen issue brief / Worker task prompt.
# Missing or conflicting markers stay 'unknown' — a phase is never guessed.
SESSION_PHASES = frozenset({'delivery', 'development', 'unknown'})
ENTRY_SCAN_LIMIT = 8192
# The delivery entry is the fixed Task Workbench instruction; it must open
# the isolated entry. A bare skill-path mention anywhere never qualifies.
_DELIVERY_ENTRY_PATTERNS = (
    re.compile(r"^\s*Run the worktree-delivery flow for this workspace\b", re.I),
    re.compile(r"^\s*Treat this as the operator['\u2019]s delivery request\b", re.I),
)
_DEVELOPMENT_ENTRY_PATTERNS = (
    re.compile(r"#\s*Frozen issue brief:", re.I),
    re.compile(r"\bFrozen issue brief\b", re.I),
    re.compile(r"\bissue-brief\.md\b", re.I),
    re.compile(r"请完成下方指定的\s*GitHub\s*Issue", re.I),
    re.compile(r"\bMentored pair is active\b"),
    re.compile(r"completion contract: before your final report", re.I),
)
_DEV_WORKING = re.compile(r"\bworking directory\s*:", re.I)
_DEV_ARCHIVE = re.compile(r"\barchive directory\s*:", re.I)


def entry_phase_markers(texts):
    """Deterministic entry-marker ids from actual entry text.

    Injected harness background (AGENTS.md instructions, environment blocks)
    is isolated before the length bound so repository prose cannot spend the
    scan budget or supply skill-path markers for the real entry.
    """
    markers = set()
    for text in texts or []:
        cleaned = isolate_entry_text(text)
        if not cleaned:
            continue
        sample = cleaned[:ENTRY_SCAN_LIMIT]
        if any(pattern.search(sample) for pattern in _DELIVERY_ENTRY_PATTERNS):
            markers.add('delivery_instruction')
        development = any(pattern.search(sample)
                          for pattern in _DEVELOPMENT_ENTRY_PATTERNS)
        if (_DEV_WORKING.search(sample) and _DEV_ARCHIVE.search(sample)):
            development = True
        if development:
            markers.add('development_attempt')
    return sorted(markers)


def phase_from_markers(markers):
    """Delivery/development/unknown from marker ids; conflicts fail closed."""
    values = set(markers or [])
    delivery = 'delivery_instruction' in values
    development = 'development_attempt' in values
    if delivery and not development:
        return 'delivery'
    if development and not delivery:
        return 'development'
    return 'unknown'


def session_entry_phase(session):
    """The recorded session entry → ``(phase, marker_ids)``.

    Adapter records keep the first non-background user message in
    ``entry_text``; sessions without it fall back to the isolated
    ``user_text``. Dispatch inbox text counts only when the entry itself
    carries no markers, and only its first marker-bearing output, so markerless
    poll notices and later turns cannot decide the phase.
    """
    texts = []
    markers = []
    if isinstance(session, dict):
        if 'entry_text' in session:
            entry = session.get('entry_text')
            if isinstance(entry, str) and entry.strip():
                texts.append(entry)
        else:
            user_text = session.get('user_text')
            if isinstance(user_text, str) and user_text:
                isolated = isolate_entry_text(user_text)
                if isolated:
                    texts.append(isolated)
        markers = entry_phase_markers(texts)
        if not markers:
            for item in session.get('dispatch_text') or []:
                if isinstance(item, dict) and isinstance(item.get('text'), str):
                    dispatched = entry_phase_markers([item['text']])
                    if dispatched:
                        texts.append(item['text'])
                        markers = sorted(set(markers) | set(dispatched))
                        break
    return phase_from_markers(markers), markers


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


def _write_path(step):
    """Normalized path a write step targets, or None when the scope is unclear.

    Only structured path fields count: ``object`` may hold a command line for
    collected calls, so an unrecognized write conservatively breaks every
    read segment rather than being ignored as "irrelevant".
    """
    detail = step.get('detail') or {}
    scope = step.get('readScope') or {}
    for value in (detail.get('path'), scope.get('path')):
        path = _norm_path(value)
        if path:
            return path
    return None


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
    version = 'v2'
    mechanism = MECHANISMS[DUPLICATE_READ]
    all_candidates = []
    pending = []
    total_reads = 0
    for attempt in document.get('attempts') or []:
        steps = attempt.get('steps') or []
        # Writes are episode boundaries, indexed once per attempt. A write
        # whose path is proven different from a read key is irrelevant to
        # that key; an unclear write scope conservatively breaks every key.
        write_events = [(step.get('seq'), _write_path(step))
                        for step in steps
                        if _is_write(step)
                        and isinstance(step.get('seq'), int)]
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
            excluded = []
            kept = []
            for step in reads:
                if _is_forced_recheck(step):
                    excluded.append({'seq': step.get('seq'),
                                     'reason': 'forced_recheck'})
                    continue
                kept.append(step)
            # Segment the kept reads at writes that may touch this path: an
            # edit ends the old segment and the next read becomes the new
            # segment's head, so read→edit→read→read still surfaces the
            # post-edit pair instead of dropping every read after the edit.
            segments = [[]]
            previous_seq = None
            for step in kept:
                current_seq = step.get('seq')
                if isinstance(previous_seq, int) and isinstance(current_seq, int):
                    broken = any(
                        previous_seq < write_seq < current_seq
                        and (write_path is None or write_path == path)
                        for write_seq, write_path in write_events)
                    if broken:
                        segments.append([])
                segments[-1].append(step)
                if isinstance(current_seq, int):
                    previous_seq = current_seq
            for segment in segments:
                # Split the seq-ordered reads into consecutive equal-digest
                # runs. Only adjacent unchanged reads are a duplicate pair:
                # a divergent (or unverified) read in the middle proves the
                # content changed, so the same digest recurring on both
                # sides is two episodes, not one unchanged group. A run of
                # None digests stays pending.
                runs = []
                for step in segment:
                    digest = step.get('contentDigest')
                    if runs and runs[-1][0] == digest:
                        runs[-1][1].append(step)
                    else:
                        runs.append((digest, [step]))
                for digest, group in runs:
                    if len(group) < 2:
                        continue
                    gaps = []
                    if digest is None:
                        gaps.append('content_digest_missing_or_divergent')
                    writes_covered = all(
                        (step.get('writes') or {}).get('covered') is True
                        for step in group)
                    if not writes_covered:
                        gaps.append('write_coverage_incomplete')
                    entry = {
                        'path': path, 'range': selector,
                        'reads': len(group),
                        'firstSeq': group[0].get('seq'),
                        'lastSeq': group[-1].get('seq'),
                        'contentDigest': digest,
                        'excluded': excluded,
                        'evidence': [_evidence(attempt, step)
                                     for step in group],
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
            is_query = step.get('kind') == 'tool' and bool(detail.get('query'))
            breaks = bool(polling.get('breaksSeries'))
            if not is_query and not breaks:
                # Non-query steps (turns, reads, transitions) do not
                # themselves constitute a different poll: the series is over
                # the sequence of status queries, not adjacent trace rows.
                # A state-changing write between polls is an episode boundary.
                if _is_write(step):
                    flush()
                continue
            key = (step.get('kind'), step.get('tool'), step.get('object'))
            continues = bool(run) and key == (
                run[-1].get('kind'), run[-1].get('tool'),
                run[-1].get('object')) \
                and step.get('progressDigest') == run[0].get('progressDigest')
            if (is_query and step.get('tool')
                    and step.get('progressDigest') is not None
                    and not breaks):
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


def _detect_large_output(document, policy):
    """large_output.v1 — where the recorded output bytes actually went.

    Pure observation: totals, coverage, the largest calls and the share the
    top-K hold, threshold crossings and truncations, with event references.
    Bytes are never converted into tokens or time, and missing coverage is
    reported as a count gap — the answer is ``observed`` or
    ``insufficient_evidence``, never ``hit``.
    """
    version = 'v1'
    mechanism = MECHANISMS[LARGE_OUTPUT]
    policy = policy or {}
    threshold = policy.get('thresholdBytes', 15360)
    top_k = policy.get('topK', 5)
    events = []
    tool_steps = 0
    bytes_known = truncated_known = 0
    truncated_count = over_threshold = 0
    for attempt in document.get('attempts') or []:
        for step in attempt.get('steps') or []:
            if step.get('kind') != 'tool':
                continue
            tool_steps += 1
            detail = step.get('detail') or {}
            size = detail.get('recordedOutputBytes')
            truncated = detail.get('outputTruncated')
            if isinstance(size, (int, float)) and not isinstance(size, bool):
                bytes_known += 1
                events.append({
                    'attemptId': attempt.get('attemptId'),
                    'seq': step.get('seq'),
                    'bytes': size,
                    'truncated': truncated is True,
                    'measurementScope': detail.get('measurementScope'),
                })
                if isinstance(threshold, (int, float)) and size > threshold:
                    over_threshold += 1
            if truncated is not None:
                truncated_known += 1
                if truncated is True:
                    truncated_count += 1
    total = sum(row['bytes'] for row in events)
    ranked = sorted(events, key=lambda row: -row['bytes'])[:top_k]
    for row in ranked:
        row['share'] = (row['bytes'] / total) if total else None
    counts = {
        'toolSteps': tool_steps,
        'withOutputBytes': bytes_known,
        'totalOutputBytes': total if bytes_known else None,
        'maxSingleBytes': ranked[0]['bytes'] if ranked else None,
        'overThreshold': over_threshold,
        'thresholdBytes': threshold,
        'truncatedCalls': truncated_count,
        'truncatedKnown': truncated_known,
    }
    if not bytes_known:
        return _result(LARGE_OUTPUT, version, 'insufficient_evidence',
                       mechanism=mechanism, counts=counts,
                       rationale='no paired output bytes recorded on any '
                                 'tool call',
                       gaps=['output_bytes_missing'])
    return _result(LARGE_OUTPUT, version, 'observed', mechanism=mechanism,
                   candidates=[{'topOutputs': ranked,
                                'totalOutputBytes': total,
                                'coverage': {'withBytes': bytes_known,
                                             'toolSteps': tool_steps}}],
                   counts=counts,
                   rationale='recorded output bytes observed; byte counts '
                             'are not convertible to token or time savings')


def _detect_long_wait(document, policy):
    """long_wait_or_sleep.v1 — evidence-graded wait/sleep observation.

    No strict adjacency: every tool step in an attempt is classified into one
    evidence tier — ``explicit_sleep_wait`` (a wait/sleep the record names),
    ``permission_request`` (a recorded escalation parameter — a *request*,
    never proof of human approval), ``long_low_output`` (long duration with
    little *recorded* output — builds and tests land here legitimately) and
    ``unexplained_duration`` (long with nothing else to say, *including* an
    unrecorded output size: unknown bytes are not zero bytes). The detector
    aggregates per attempt, allows interleaved steps, and always answers
    ``observed``/``insufficient_evidence`` — low-output work is labelled, not
    condemned.
    """
    version = 'v1'
    mechanism = MECHANISMS[LONG_WAIT]
    policy = policy or {}
    min_wait = policy.get('minWaitMs', 30000)
    low_output = policy.get('lowOutputBytes', 1024)
    sleep_name = re.compile(r'^(wait|sleep|await|poll|check|status|watch)$')
    sleep_command = re.compile(r'\b(?:sleep|wait)\b', re.I)
    tiers = ('explicit_sleep_wait', 'permission_request',
             'long_low_output', 'unexplained_duration')
    per_attempt = []
    total_events = total_wait_ms = 0
    tier_counts = {tier: 0 for tier in tiers}
    tier_ms = {tier: 0 for tier in tiers}
    refs = []
    durations_seen = 0
    for attempt in document.get('attempts') or []:
        counts = {tier: 0 for tier in tiers}
        ms = {tier: 0 for tier in tiers}
        attempt_refs = []
        for step in attempt.get('steps') or []:
            if step.get('kind') != 'tool':
                continue
            detail = step.get('detail') or {}
            duration = detail.get('durationMs')
            exec_block = detail.get('exec')
            if duration is None and isinstance(exec_block, dict):
                start, end = exec_block.get('start'), exec_block.get('end')
                if isinstance(start, (int, float)) and isinstance(
                        end, (int, float)) and end >= start:
                    duration = end - start
            if isinstance(duration, (int, float)) and not isinstance(
                    duration, bool):
                durations_seen += 1
            name = (step.get('tool') or '').lower()
            command = detail.get('command')
            polling = detail.get('polling') or {}
            explicit = (sleep_name.match(name) or bool(command
                                                      and sleep_command
                                                      .search(command))
                        or bool(polling.get('normalWait')))
            permission = bool(detail.get('requiresEscalation'))
            out_bytes = detail.get('recordedOutputBytes')
            # Only a *recorded* small output earns long_low_output; unknown
            # bytes (None) fall through to unexplained_duration — a missing
            # measurement is not evidence of a quiet call. A recorded 0 still
            # counts as low output.
            low_output_hit = (isinstance(out_bytes, (int, float))
                              and not isinstance(out_bytes, bool)
                              and out_bytes < low_output)
            long_duration = isinstance(duration, (int, float)) \
                and not isinstance(duration, bool) and duration >= min_wait
            if explicit:
                tier = 'explicit_sleep_wait'
            elif permission:
                tier = 'permission_request'
            elif long_duration and low_output_hit:
                tier = 'long_low_output'
            elif long_duration:
                tier = 'unexplained_duration'
            else:
                continue
            counts[tier] += 1
            tier_counts[tier] += 1
            total_events += 1
            if isinstance(duration, (int, float)) and not isinstance(
                    duration, bool):
                ms[tier] += duration
                tier_ms[tier] += duration
                total_wait_ms += duration
            if len(refs) < 50:
                attempt_refs.append({'attemptId': attempt.get('attemptId'),
                                     'seq': step.get('seq'), 'tier': tier})
        if any(counts.values()):
            per_attempt.append({'attemptId': attempt.get('attemptId'),
                                'counts': counts, 'durationMs': ms})
            refs.extend(attempt_refs)
    counts_out = {'events': total_events, 'byTier': tier_counts,
                  'durationMsByTier': tier_ms,
                  'totalWaitMs': total_wait_ms or None,
                  'minWaitMs': min_wait, 'lowOutputBytes': low_output}
    if not durations_seen and not total_events:
        return _result(LONG_WAIT, version, 'insufficient_evidence',
                       mechanism=mechanism, counts=counts_out,
                       rationale='no tool-call durations or wait signals '
                                 'recorded',
                       gaps=['wait_evidence_missing'])
    return _result(LONG_WAIT, version, 'observed', mechanism=mechanism,
                   candidates=[{'perAttempt': per_attempt,
                                'events': refs}],
                   counts=counts_out,
                   rationale='wait/sleep evidence graded and aggregated; '
                             'labels are observations, not waste verdicts')


def _subtract_segments(covered_a, covered_b):
    """The ``a \\ b`` segments of two merged covers (both sorted disjoint)."""
    segments = []
    for lo, hi in covered_a:
        cursor = lo
        for blo, bhi in covered_b:
            if bhi <= cursor:
                continue
            if blo >= hi:
                break
            if blo > cursor:
                segments.append((cursor, min(hi, blo)))
            cursor = max(cursor, bhi)
            if cursor >= hi:
                break
        if cursor < hi:
            segments.append((cursor, hi))
    return segments


def _session_open(attempt):
    for step in attempt.get('steps') or []:
        detail = step.get('detail') or {}
        if detail.get('phase') == 'session_open':
            return detail
    return {}


def _session_phase(open_detail):
    """Session phase from the recorded entry evidence; unknown otherwise."""
    if not isinstance(open_detail, dict):
        return 'unknown'
    recorded = open_detail.get('sessionPhase')
    if recorded in SESSION_PHASES:
        return recorded
    markers = open_detail.get('entryMarkers')
    if isinstance(markers, (list, tuple)):
        return phase_from_markers(
            [item for item in markers if isinstance(item, str)])
    return 'unknown'


def _token_number(value):
    return (value if isinstance(value, (int, float))
            and not isinstance(value, bool) else None)


def _first_token_number(source, keys):
    if not isinstance(source, dict):
        return None
    for key in keys:
        number = _token_number(source.get(key))
        if number is not None:
            return number
    return None


def _usage_tokens(attempt):
    """Recorded session token counts from the usage note; missing stays None."""
    result = {'inputTokens': None, 'outputTokens': None, 'totalTokens': None}
    for step in attempt.get('steps') or []:
        detail = step.get('detail') or {}
        if detail.get('phase') != 'usage':
            continue
        tokens = step.get('tokens') if isinstance(step.get('tokens'), dict) else {}
        fields = detail.get('fields') if isinstance(detail.get('fields'), dict) else {}
        attribution = tokens.get('attribution')
        recorded = attribution == 'recorded' or (
            attribution is None
            and any(_token_number(value) is not None
                    for value in list(fields.values()) + [tokens.get('value')]))
        if attribution == 'unrecorded' or not recorded:
            result = {'inputTokens': None, 'outputTokens': None,
                      'totalTokens': None}
            continue
        total = _token_number(tokens.get('value'))
        if total is None:
            total = _first_token_number(
                fields, ('total_tokens', 'totalTokens', 'total'))
        if total is None:
            total = _first_token_number(
                detail, ('totalTokens', 'total_tokens', 'total'))
        input_tokens = _first_token_number(
            fields, ('input', 'input_tokens', 'inputTokens'))
        if input_tokens is None:
            input_tokens = _first_token_number(
                detail, ('inputTokens', 'input_tokens', 'input'))
        output_tokens = _first_token_number(
            fields, ('output', 'output_tokens', 'outputTokens'))
        if output_tokens is None:
            output_tokens = _first_token_number(
                detail, ('outputTokens', 'output_tokens', 'output'))
        result = {'inputTokens': input_tokens,
                  'outputTokens': output_tokens,
                  'totalTokens': total}
    return result


def _is_turn_step(step):
    detail = step.get('detail') or {}
    return step.get('kind') == 'note' and detail.get('phase') == 'turn'


_SLEEP_NAME = re.compile(r'^(wait|sleep|await|poll|check|status|watch)$')
_SLEEP_COMMAND = re.compile(r'\b(?:sleep|wait)\b', re.I)

_PROVIDER_RETRY_REASONS = efficiency.PROVIDER_RETRY_REASONS


def _retry_status_code(detail):
    """Normalize a recorded HTTP status code (int or numeric string)."""
    status = detail.get('statusCode', detail.get('status_code'))
    if isinstance(status, str) and status.strip().isdigit():
        status = int(status.strip())
    if isinstance(status, bool) or not isinstance(status, int):
        return None
    return status


def _provider_retry_interval(step):
    """Deterministic retry-wait interval from an explicit retry event step.

    Only a note step whose detail declares ``phase == 'provider_retry_wait'``
    with ``evidence == 'explicit_retry_event'`` and a recorded retry signal
    (HTTP 429, a whitelisted retry/rate-limit/backoff reason or a positive
    ``retryAfterMs``) plus a measured exec interval qualifies. Anything else
    fails closed: duration alone never proves a provider throttle, so the
    interval stays unattributed.
    """
    if step.get('kind') != 'note':
        return None
    detail = step.get('detail') or {}
    if detail.get('phase') != 'provider_retry_wait':
        return None
    if detail.get('evidence') != 'explicit_retry_event':
        return None
    status = _retry_status_code(detail)
    reason = detail.get('reason')
    reason_key = (reason.strip().lower().replace('-', '_').replace(' ', '_')
                  if isinstance(reason, str) else None)
    retry_after = detail.get('retryAfterMs', detail.get('retry_after_ms'))
    if isinstance(retry_after, bool) or not isinstance(retry_after, (int, float)):
        retry_after = None
    if retry_after is not None and retry_after <= 0:
        retry_after = None
    if not (status == 429 or reason_key in _PROVIDER_RETRY_REASONS
            or retry_after is not None):
        return None
    return efficiency._interval(step)


def _intersect_segments(covered_a, covered_b):
    """The ``a ∩ b`` segments of two sorted disjoint covers."""
    segments = []
    for alo, ahi in covered_a:
        for blo, bhi in covered_b:
            lo, hi = max(alo, blo), min(ahi, bhi)
            if lo < hi:
                segments.append((lo, hi))
    return segments


def _merge_retry_entries(entries):
    """Merge overlapping explicit retry intervals, keeping evidence fields."""
    merged = []
    for entry in sorted(entries, key=lambda e: (
            e['interval']['start'], e['interval']['end'],
            e['step'].get('seq') or 0)):
        detail = entry['step'].get('detail') or {}
        start = entry['interval']['start']
        end = entry['interval']['end']
        seq = entry['step'].get('seq')
        reasons, statuses, lines = set(), set(), set()
        if isinstance(detail.get('reason'), str) and detail['reason']:
            reasons.add(detail['reason'])
        status = _retry_status_code(detail)
        if status is not None:
            statuses.add(status)
        source_line = detail.get('sourceLine', detail.get('line'))
        if isinstance(source_line, int) and not isinstance(source_line, bool):
            lines.add(source_line)
        if merged and start <= merged[-1]['end']:
            row = merged[-1]
            row['end'] = max(row['end'], end)
            row['events'] += 1
            if seq is not None:
                row['lastSeq'] = seq
            row['reasons'].update(reasons)
            row['statusCodes'].update(statuses)
            row['sourceLines'].update(lines)
        else:
            merged.append({'start': start, 'end': end, 'events': 1,
                           'firstSeq': seq, 'lastSeq': seq,
                           'reasons': reasons, 'statusCodes': statuses,
                           'sourceLines': lines})
    for row in merged:
        row['reasons'] = sorted(row['reasons'])
        row['statusCodes'] = sorted(row['statusCodes'])
        row['sourceLines'] = sorted(row['sourceLines'])
        for key in ('statusCodes', 'sourceLines'):
            if not row[key]:
                row.pop(key)
    return merged


def _poll_step(step):
    """A recorded status/wait query: the same signals long_wait grades as
    ``explicit_sleep_wait`` plus the collector's ``query`` verdict."""
    if step.get('kind') != 'tool':
        return False
    detail = step.get('detail') or {}
    if detail.get('query') or (detail.get('polling') or {}).get('normalWait'):
        return True
    name = (step.get('tool') or '').strip().lower()
    if _SLEEP_NAME.match(name):
        return True
    command = detail.get('command')
    return bool(command and _SLEEP_COMMAND.search(command))


def _wait_tier(step, low_output):
    """The long_wait_or_sleep evidence tier for one long tool call."""
    detail = step.get('detail') or {}
    name = (step.get('tool') or '').lower()
    command = detail.get('command')
    polling = detail.get('polling') or {}
    if (_SLEEP_NAME.match(name) or (command and _SLEEP_COMMAND.search(command))
            or polling.get('normalWait')):
        return 'explicit_sleep_wait'
    if detail.get('requiresEscalation'):
        return 'permission_request'
    out_bytes = detail.get('recordedOutputBytes')
    low_hit = (isinstance(out_bytes, (int, float))
               and not isinstance(out_bytes, bool)
               and out_bytes < low_output)
    if low_hit:
        return 'long_low_output'
    return 'unexplained_duration'


def _detect_long_session_span(document, policy):
    """long_session_span.v1 — which sessions ran long and where the time went.

    Per attempt, the recorded timeline is split into measured segments:
    long tool calls (graded with the ``long_wait_or_sleep`` evidence tiers),
    consecutive sleep/check poll series (``poll_series``), and the
    turn-coverage remainder no tool call explains. An explicit retry event
    with recorded 429/retry/backoff timestamps carves its interval out of
    that remainder as ``provider_retry_wait``; a remainder segment is
    ``delegated_agent_wait`` only when a *recorded* ``parentThreadId`` link
    ties a child attempt whose exec intervals overlap it; time overlap alone
    never proves parentage, and no duration threshold infers throttling, so
    everything else stays ``model_or_unattributed``. Pure observation:
    ``observed`` or ``insufficient_evidence``, never ``hit``.
    """
    version = 'v1'
    mechanism = MECHANISMS[LONG_SESSION_SPAN]
    policy = policy or {}
    min_segment = policy.get('minSegmentMs', 30000)
    top_k = policy.get('topK', 5)
    min_polls = policy.get('minPollSteps', 2)
    low_output = policy.get('lowOutputBytes', 1024)

    def _clock_key(interval):
        return interval['clockKey']

    # First pass: per-attempt measured intervals grouped by clock key, plus
    # the session_open link fields used for delegated-wait attribution.
    attempt_rows = []
    measured_any = False
    for attempt in document.get('attempts') or []:
        open_detail = _session_open(attempt)
        groups = {}
        stamps = []
        for step in attempt.get('steps') or []:
            at = step.get('at')
            if isinstance(at, (int, float)) and not isinstance(at, bool):
                stamps.append(at)
            interval = efficiency._interval(step)
            if interval is None:
                continue
            measured_any = True
            key = _clock_key(interval)
            entry = {'step': step, 'interval': interval}
            if step.get('kind') == 'tool':
                groups.setdefault(key, {'tool': [], 'turn': [], 'retry': []})
                groups[key]['tool'].append(entry)
            elif _is_turn_step(step):
                groups.setdefault(key, {'tool': [], 'turn': [], 'retry': []})
                groups[key]['turn'].append(entry)
            else:
                retry_interval = _provider_retry_interval(step)
                if retry_interval is not None:
                    groups.setdefault(key, {'tool': [], 'turn': [],
                                            'retry': []})
                    groups[key]['retry'].append(
                        {'step': step, 'interval': retry_interval})
        attempt_rows.append({
            'attempt': attempt, 'open': open_detail,
            'groups': groups,
            'spanMs': (max(stamps) - min(stamps)) if stamps else None,
            'phase': _session_phase(open_detail),
            'tokens': _usage_tokens(attempt),
        })

    counts = {'attempts': len(attempt_rows), 'segments': 0,
              'pollSeries': 0, 'delegatedWaitSegments': 0,
              'providerRetryWaitSegments': 0, 'byCause': {}}
    candidates = []
    for index, row in enumerate(attempt_rows):
        session_id = row['open'].get('sessionId')
        segments = []
        for clock_key, group in sorted(
                row['groups'].items(),
                key=lambda item: (item[0][0], item[0][1] or '')):
            label = ('%s' % clock_key[0] if clock_key[1] is None
                     else '%s#%s' % clock_key)
            tool_rows = sorted(group['tool'],
                               key=lambda e: e['step'].get('seq') or 0)
            # Poll runs: consecutive poll-flagged tool steps; a non-poll
            # tool step or a write ends the series. Non-tool steps do not.
            runs = []
            current = []

            def flush_run():
                if current:
                    runs.append(list(current))
                    current.clear()

            for entry in tool_rows:
                step = entry['step']
                if _poll_step(step) and not _is_write(step):
                    current.append(entry)
                else:
                    flush_run()
            flush_run()
            poll_spans = []
            in_poll_run = set()
            for run in runs:
                if len(run) < min_polls:
                    continue
                timed = [e for e in run if e['interval'] is not None]
                if not timed:
                    continue
                start = min(e['interval']['start'] for e in timed)
                end = max(e['interval']['end'] for e in timed)
                if end - start < min_segment:
                    continue
                poll_spans.append((start, end))
                for e in run:
                    in_poll_run.add(e['step'].get('seq'))
                first = run[0]['step']
                segments.append({
                    'start': start, 'end': end, 'durationMs': end - start,
                    'clockSource': label, 'cause': 'poll_series',
                    'polls': len(run),
                    'toolMs': sum(e['interval']['end'] - e['interval']['start']
                                  for e in timed),
                    'object': first.get('object'),
                    'firstSeq': first.get('seq'),
                    'lastSeq': run[-1]['step'].get('seq'),
                })
            # Long tool calls outside a qualified poll series reuse the
            # long_wait_or_sleep evidence tiers.
            for entry in tool_rows:
                step = entry['step']
                interval = entry['interval']
                if interval is None or step.get('seq') in in_poll_run:
                    continue
                duration = interval['end'] - interval['start']
                if duration < min_segment:
                    continue
                tier = _wait_tier(step, low_output)
                detail = step.get('detail') or {}
                segments.append({
                    'start': interval['start'], 'end': interval['end'],
                    'durationMs': duration, 'clockSource': label,
                    'cause': tier, 'tool': step.get('tool'),
                    'command': detail.get('command'),
                    'seq': step.get('seq'),
                })
            # Turn-coverage remainder: what no tool call (or qualified poll
            # episode) explains. Delegated wait needs a recorded
            # parentThreadId link plus exec overlap — never time overlap
            # alone.
            call_intervals = [(e['interval']['start'], e['interval']['end'])
                              for e in tool_rows if e['interval']]
            turn_intervals = [(e['interval']['start'], e['interval']['end'])
                              for e in group['turn'] if e['interval']]
            covered_calls = efficiency._covered(call_intervals + poll_spans)
            remainder = _subtract_segments(
                efficiency._covered(turn_intervals), covered_calls)
            # Explicit provider retry/rate-limit events carve their measured
            # interval out of the remainder before any attribution guess.
            retry_rows = _merge_retry_entries(group.get('retry') or [])
            if retry_rows:
                retry_cover = efficiency._covered(
                    [(item['start'], item['end']) for item in retry_rows])
                for retry_row in retry_rows:
                    for lo, hi in _intersect_segments(
                            remainder,
                            [(retry_row['start'], retry_row['end'])]):
                        if hi - lo < min_segment:
                            continue
                        segment = {
                            'start': lo, 'end': hi, 'durationMs': hi - lo,
                            'clockSource': label,
                            'cause': 'provider_retry_wait',
                            'events': retry_row['events'],
                            'reasons': retry_row['reasons'],
                            'firstSeq': retry_row['firstSeq'],
                            'lastSeq': retry_row['lastSeq'],
                        }
                        if 'statusCodes' in retry_row:
                            segment['statusCodes'] = retry_row['statusCodes']
                        if 'sourceLines' in retry_row:
                            segment['sourceLines'] = retry_row['sourceLines']
                        segments.append(segment)
                        counts['providerRetryWaitSegments'] += 1
                remainder = _subtract_segments(remainder, retry_cover)
            # Exec intervals of every other attempt, kept for the overlap
            # check; the parentThreadId equality below is the only link.
            child_exec = []
            for other_index, other in enumerate(attempt_rows):
                if other_index == index:
                    continue
                intervals = []
                for other_group in other['groups'].values():
                    for kind in ('tool', 'turn'):
                        for e in other_group[kind]:
                            iv = e['interval']
                            intervals.append((iv['start'], iv['end']))
                if intervals:
                    child_exec.append((other, intervals))
            for lo, hi in remainder:
                if hi - lo < min_segment:
                    continue
                linked_children = []
                unproven = 0
                for other, intervals in child_exec:
                    overlap = any(iv_lo < hi and iv_hi > lo
                                  for iv_lo, iv_hi in intervals)
                    if not overlap:
                        continue
                    if (other['open'].get('parentThreadId')
                            and other['open'].get('parentThreadId')
                            == session_id):
                        linked_children.append(other['attempt'].get('attemptId'))
                    else:
                        unproven += 1
                if linked_children:
                    segments.append({
                        'start': lo, 'end': hi, 'durationMs': hi - lo,
                        'clockSource': label,
                        'cause': 'delegated_agent_wait',
                        'childAttemptIds': sorted(linked_children),
                        'unprovenChildOverlaps': unproven or None,
                    })
                    counts['delegatedWaitSegments'] += 1
                else:
                    segments.append({
                        'start': lo, 'end': hi, 'durationMs': hi - lo,
                        'clockSource': label,
                        'cause': 'model_or_unattributed',
                        'unprovenChildOverlaps': unproven or None,
                    })
        segments.sort(key=lambda seg: -seg['durationMs'])
        by_cause = {}
        for seg in segments:
            by_cause[seg['cause']] = by_cause.get(seg['cause'], 0) + 1
            counts['byCause'][seg['cause']] = \
                counts['byCause'].get(seg['cause'], 0) + 1
        counts['segments'] += len(segments)
        counts['pollSeries'] += sum(
            1 for seg in segments if seg['cause'] == 'poll_series')
        candidates.append({
            'attemptId': row['attempt'].get('attemptId'),
            'agent': row['open'].get('agent') or row['attempt'].get('origin'),
            'sessionId': session_id,
            'parentThreadId': row['open'].get('parentThreadId'),
            'threadSource': row['open'].get('threadSource'),
            'phase': row['phase'],
            'tokens': dict(row['tokens']),
            'sessionSpanMs': row['spanMs'],
            'segmentCount': len(segments),
            'segments': segments[:top_k],
            'byCause': by_cause,
        })
    counts['measuredAttempts'] = sum(
        1 for row in attempt_rows if row['spanMs'] is not None)
    if not measured_any:
        return _result(LONG_SESSION_SPAN, version, 'insufficient_evidence',
                       mechanism=mechanism, counts=counts,
                       rationale='no measured tool or turn intervals recorded',
                       gaps=['session_span_evidence_missing'])
    return _result(LONG_SESSION_SPAN, version, 'observed',
                   mechanism=mechanism, candidates=candidates, counts=counts,
                   rationale='per-attempt long segments attributed by recorded '
                             'evidence; unattributed time stays unattributed')


_DETECTORS = {
    DUPLICATE_READ: (_detect_duplicate_read, 'duplicate_read.v2'),
    NO_PROGRESS_POLL: (_detect_no_progress_poll, 'no_progress_poll.v1'),
    LARGE_OUTPUT: (_detect_large_output, 'large_output.v1'),
    LONG_WAIT: (_detect_long_wait, 'long_wait_or_sleep.v1'),
    LONG_SESSION_SPAN: (_detect_long_session_span, 'long_session_span.v1'),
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
    if detector_id in (NO_PROGRESS_POLL, LARGE_OUTPUT, LONG_WAIT,
                       LONG_SESSION_SPAN):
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
