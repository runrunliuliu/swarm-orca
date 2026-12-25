"""Before/after efficiency baseline comparison (issue #487, O-A-I-V stage V).

Consumes the artifacts the pipeline already produces — ``auto_evolve_efficiency``
analyses and the ``long_session_span`` attribution snapshot — and compares two
sets (``before`` vs ``after``) on wall-clock span, attribution-bucket share,
measured steps and, when the input records a first-attempt outcome, first
acceptance rate.

The tool is deterministic, read-only and stdlib-only: it opens the two input
files, computes quantiles and shares, and prints JSON or a text summary. It
never writes state, never touches the network, and never converts missing
evidence into zero — every metric carries its own ``status`` and an
``insufficient_evidence`` answer names the missing reason instead of guessing.

Accepted inputs (auto-detected per item):

* a trace document (``schemaVersion`` = trace schema) — analyzed and attributed
  here with the same functions the live pipeline uses;
* a live trace row or a bare ``auto_evolve_efficiency.analyze`` report — must
  carry ``analysis`` (or ``dimensions``+``attempts``) and may carry
  ``efficiencyDetections.long_session_span``;
* a normalized session record — ``sessionSpanMs`` / ``measuredSteps`` /
  ``clockSource`` plus ``segments`` (``{cause, durationMs[, clockSource]}``) or
  an ``attribution`` bucket map, and optionally ``firstOutcome`` or ``accepted``.

Clock discipline mirrors the detectors: a session contributes to the timed
metrics only when its time report resolves to exactly one clock source, and the
two sides must share at least one clock-source root — disjoint or unverifiable
clocks make the timed metrics ``insufficient_evidence``, never a fabricated
delta.
"""

import argparse
import json
import sys

import auto_evolve_efficiency as efficiency
import auto_evolve_efficiency_detect as eff_detect
import auto_evolve_lifecycle as lifecycle
import auto_evolve_trace as trace

COMPARE_SCHEMA_VERSION = 1
DEFAULT_MIN_SAMPLES = 3

# Attribution buckets reported by the comparison. ``long_wait`` folds the four
# long_wait_or_sleep evidence tiers into the single bucket the issue names;
# anything else the detector records lands in ``other`` and stays visible.
BUCKETS = ('poll_series', 'delegated_agent_wait', 'long_wait',
           'model_or_unattributed')
OTHER_BUCKET = 'other'
ALL_BUCKETS = BUCKETS + (OTHER_BUCKET,)
LONG_WAIT_CAUSES = frozenset({'explicit_sleep_wait', 'permission_request',
                              'long_low_output', 'unexplained_duration'})

# Outcome labels that count as first-acceptance. ``recovered`` reached a
# positive state after a recorded recovery marker, so it is an acceptance;
# ``unknown`` is a recorded verdict that counts in the denominator only.
ACCEPTED_LABELS = frozenset({'success', 'recovered'})


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _bucket(cause):
    if cause in ('poll_series', 'delegated_agent_wait', 'long_wait',
                 'model_or_unattributed'):
        return cause
    if cause in LONG_WAIT_CAUSES:
        return 'long_wait'
    return OTHER_BUCKET


def _quantile(values, q):
    """Linear-interpolation quantile; ``values`` must be sorted."""
    if not values:
        return None
    position = (len(values) - 1) * q
    low = int(position)
    high = min(low + 1, len(values) - 1)
    fraction = position - low
    return values[low] + (values[high] - values[low]) * fraction


def _clock_root(label):
    """The comparable part of a clock label: ``source`` or ``source#id``."""
    if not isinstance(label, str) or not label:
        return None
    return label.split('#', 1)[0]


# ---------------------------------------------------------------------------
# Input loading: one item → session records plus an optional first outcome.
# ---------------------------------------------------------------------------

def _items(document):
    if isinstance(document, list):
        return document
    if isinstance(document, dict):
        for key in ('sessions', 'rows', 'items', 'records', 'traces'):
            if isinstance(document.get(key), list):
                return document[key]
        return [document]
    raise lifecycle.LifecycleError('compare_input_invalid',
                                   type(document).__name__)


def _outcome_from_item(item, analysis):
    """First-attempt acceptance label for one input item, or None.

    Only a *first-attempt* verdict counts: a trace document's classified
    ``outcome.attempts[0]`` or an explicit ``firstOutcome``/``accepted`` field.
    A live row's task-level ``outcome`` string is a rollup across retries and is
    deliberately not used as a first-acceptance signal.
    """
    explicit = item.get('firstOutcome')
    if isinstance(explicit, str) and explicit:
        known = explicit in trace.OUTCOME_LABELS
        return {'label': explicit,
                'accepted': (explicit in ACCEPTED_LABELS) if known else None}
    accepted = item.get('accepted')
    if isinstance(accepted, bool):
        return {'label': None, 'accepted': accepted}
    outcome = item.get('outcome')
    if isinstance(outcome, dict):
        attempts = outcome.get('attempts') or []
        if attempts:
            label = ((attempts[0] or {}).get('outcome') or {}).get('label')
            if isinstance(label, str) and label:
                known = label in trace.OUTCOME_LABELS
                return {'label': label,
                        'accepted': (label in ACCEPTED_LABELS)
                        if known else None}
    if (isinstance(item, dict) and item.get('schemaVersion')
            == trace.TRACE_SCHEMA_VERSION and 'attempts' in item):
        classified = trace.classify_trace(item)
        attempts = classified.get('attempts') or []
        if attempts:
            label = ((attempts[0] or {}).get('outcome') or {}).get('label')
            return {'label': label, 'accepted': label in ACCEPTED_LABELS}
    return None


def _session_from_normalized(item):
    clock = item.get('clockSource') or item.get('clock')
    clocks = item.get('clockSources')
    if isinstance(clocks, list):
        clock = clocks[0] if len(clocks) == 1 else None
    attribution = None
    truncated = False
    if 'attribution' in item and isinstance(item['attribution'], dict):
        # Keys may be raw detector causes (``explicit_sleep_wait``) or bucket
        # names (``long_wait``); both normalize into ALL_BUCKETS so the share
        # denominator stays exact.
        attribution = {}
        for key, ms in item['attribution'].items():
            if _number(ms):
                bucket = _bucket(key)
                attribution[bucket] = attribution.get(bucket, 0) + ms
    elif 'segments' in item and isinstance(item['segments'], list):
        labels = set()
        buckets = {}
        for segment in item['segments']:
            if not isinstance(segment, dict):
                continue
            label = segment.get('clockSource')
            if label:
                labels.add(label)
            duration = segment.get('durationMs')
            if _number(duration):
                bucket = _bucket(segment.get('cause'))
                buckets[bucket] = buckets.get(bucket, 0) + duration
        declared = item.get('segmentCount')
        truncated = (_number(declared)
                     and declared > len(item['segments']))
        # Segments spanning several clock labels cannot be pooled into one
        # share; the session keeps its span but loses its attribution.
        attribution = buckets if len(labels) <= 1 else None
    return {
        'attemptId': item.get('attemptId'),
        'spanMs': item.get('sessionSpanMs'),
        'measuredSteps': item.get('measuredSteps'),
        'clock': clock if isinstance(clock, str) and clock else None,
        'attribution': attribution,
        'attributionTruncated': bool(truncated),
    }


def _sessions_from_analysis(analysis, detection):
    detector = ((detection or {}).get(eff_detect.LONG_SESSION_SPAN) or {})
    attributed = {}
    if detector.get('status') == 'observed':
        for candidate in detector.get('candidates') or []:
            attributed[candidate.get('attemptId')] = candidate
    sessions = []
    for attempt in (analysis or {}).get('attempts') or []:
        time_report = ((attempt.get('dimensions') or {}).get('time') or {})
        clocks = time_report.get('clockSources') or []
        candidate = attributed.get(attempt.get('attemptId'))
        attribution = None
        truncated = False
        if candidate is not None:
            segments = candidate.get('segments') or []
            labels = {seg.get('clockSource') for seg in segments
                      if seg.get('clockSource')}
            buckets = {}
            for seg in segments:
                duration = seg.get('durationMs')
                if _number(duration):
                    bucket = _bucket(seg.get('cause'))
                    buckets[bucket] = buckets.get(bucket, 0) + duration
            declared = candidate.get('segmentCount')
            truncated = (_number(declared)
                         and declared > len(segments))
            attribution = buckets if len(labels) <= 1 else None
        sessions.append({
            'attemptId': attempt.get('attemptId'),
            'spanMs': time_report.get('sessionSpanMs'),
            'measuredSteps': time_report.get('measuredSteps'),
            'clock': clocks[0] if len(clocks) == 1 else None,
            'attribution': attribution,
            'attributionTruncated': truncated,
        })
    return sessions


def _load_side(document, label):
    """All sessions and first-outcome records of one input document."""
    sessions, outcomes = [], []
    for item in _items(document):
        require(isinstance(item, dict), 'compare_item_invalid', label)
        outcome = _outcome_from_item(item, item.get('analysis'))
        if outcome is not None:
            outcomes.append(outcome)
        if (item.get('schemaVersion') == trace.TRACE_SCHEMA_VERSION
                and 'attempts' in item):
            analysis = efficiency.analyze(item)
            detection = eff_detect.detect(eff_detect.LONG_SESSION_SPAN, item)
            sessions.extend(_sessions_from_analysis(
                analysis, {eff_detect.LONG_SESSION_SPAN: detection}))
            continue
        analysis = item.get('analysis')
        if analysis is None and isinstance(item.get('dimensions'), dict) \
                and isinstance(item.get('attempts'), list):
            analysis = item
        if analysis is not None:
            sessions.extend(_sessions_from_analysis(
                analysis, item.get('efficiencyDetections')))
            continue
        if ('sessionSpanMs' in item or 'measuredSteps' in item
                or 'segments' in item or 'attribution' in item):
            sessions.append(_session_from_normalized(item))
            continue
        raise lifecycle.LifecycleError('compare_item_unrecognized', label)
    return sessions, outcomes


# ---------------------------------------------------------------------------
# Per-side metrics. Every block reports its own status; nothing is zero-filled.
# ---------------------------------------------------------------------------

def _insufficient(reason, **fields):
    return dict({'status': 'insufficient_evidence', 'reason': reason}, **fields)


def _span_metric(sessions, min_samples):
    timed = [s for s in sessions if s['clock']]
    spans = sorted(s['spanMs'] for s in timed if _number(s['spanMs']))
    fields = {'samples': len(spans),
              'excludedNoClock': len(sessions) - len(timed)}
    if len(spans) < min_samples:
        return _insufficient('samples_below_min', p50=None, p90=None, **fields)
    return {'status': 'ok', 'p50': _quantile(spans, 0.5),
            'p90': _quantile(spans, 0.9), **fields}


def _steps_metric(sessions, min_samples):
    steps = sorted(s['measuredSteps'] for s in sessions
                   if _number(s['measuredSteps']))
    fields = {'samples': len(steps)}
    if len(steps) < min_samples:
        return _insufficient('samples_below_min', p50=None, **fields)
    return {'status': 'ok', 'p50': _quantile(steps, 0.5), **fields}


def _attribution_metric(sessions, min_samples):
    attributed = [s for s in sessions if s['attribution'] is not None]
    totals = {bucket: 0 for bucket in ALL_BUCKETS}
    for session in attributed:
        for bucket, ms in session['attribution'].items():
            totals[bucket] = totals.get(bucket, 0) + ms
    total = sum(totals.values())
    fields = {'samples': len(attributed),
              'bucketMs': totals,
              'topKTruncatedSessions': sum(
                  1 for s in attributed if s['attributionTruncated']),
              'share': ({bucket: totals[bucket] / total
                         for bucket in ALL_BUCKETS} if total else None)}
    if len(attributed) < min_samples:
        return _insufficient('samples_below_min', **fields)
    if not total:
        # Every contributing session recorded zero attributed duration:
        # shares are undefined (0/0), which is reported, not zero-filled.
        return _insufficient('no_attributed_duration', **fields)
    return {'status': 'ok', **fields}


def _acceptance_metric(outcomes, min_samples):
    if not outcomes:
        return {'status': 'not_provided', 'rate': None,
                'reason': 'no_first_attempt_outcome_in_input'}
    verdicts = [o for o in outcomes
                if o.get('accepted') is not None
                or o.get('label') in trace.OUTCOME_LABELS]
    unrecognized = len(outcomes) - len(verdicts)
    accepted = sum(1 for o in verdicts if o.get('accepted'))
    total = len(verdicts)
    fields = {'rate': (accepted / total) if total else None,
              'accepted': accepted, 'total': total,
              'unrecognizedOutcomes': unrecognized}
    if total < min_samples:
        return _insufficient('samples_below_min', **fields)
    return {'status': 'ok', **fields}


def _side(sessions, outcomes, min_samples):
    timed = [s for s in sessions if s['clock']]
    clock_roots = sorted({_clock_root(s['clock']) for s in timed} - {None})
    return {
        'sessions': len(sessions),
        'outcomeRecords': len(outcomes),
        'clockSources': clock_roots,
        'metrics': {
            'sessionSpanMs': _span_metric(sessions, min_samples),
            'attribution': _attribution_metric(sessions, min_samples),
            'measuredSteps': _steps_metric(sessions, min_samples),
            'firstAcceptance': _acceptance_metric(outcomes, min_samples),
        },
    }


# ---------------------------------------------------------------------------
# Comparison + rendering.
# ---------------------------------------------------------------------------

def _metric_ok(side, name):
    return side['metrics'][name].get('status') == 'ok'


def _delta(before, after, *, timed_comparable=True):
    out = {}
    # Wall-clock-derived deltas (span quantiles, attribution shares) are only
    # meaningful when both sides resolved to the same single clock source;
    # counts and rates stay comparable regardless.
    for key in ('sessionSpanMs', 'measuredSteps'):
        if key == 'sessionSpanMs' and not timed_comparable:
            continue
        if not (_metric_ok(before, key) and _metric_ok(after, key)):
            continue
        names = ('p50', 'p90') if key == 'sessionSpanMs' else ('p50',)
        entry = {}
        for name in names:
            bv = before['metrics'][key].get(name)
            av = after['metrics'][key].get(name)
            if _number(bv) and _number(av):
                entry[name] = {
                    'delta': av - bv,
                    'deltaPct': ((av - bv) / bv * 100.0) if bv else None,
                }
        if entry:
            out[key] = entry
    if timed_comparable and _metric_ok(before, 'attribution') \
            and _metric_ok(after, 'attribution'):
        b_share = before['metrics']['attribution'].get('share')
        a_share = after['metrics']['attribution'].get('share')
        if isinstance(b_share, dict) and isinstance(a_share, dict):
            out['attributionShare'] = {
                bucket: {'deltaShare': (a_share.get(bucket) or 0)
                         - (b_share.get(bucket) or 0)}
                for bucket in ALL_BUCKETS}
    if (_metric_ok(before, 'firstAcceptance')
            and _metric_ok(after, 'firstAcceptance')):
        b_rate = before['metrics']['firstAcceptance'].get('rate')
        a_rate = after['metrics']['firstAcceptance'].get('rate')
        if _number(b_rate) and _number(a_rate):
            out['firstAcceptanceRate'] = {'deltaShare': a_rate - b_rate}
    return out


def compare(before_doc, after_doc, *, min_samples=DEFAULT_MIN_SAMPLES,
            before_label='before', after_label='after'):
    """Deterministic before/after report; read-only, no I/O beyond inputs."""
    require(isinstance(min_samples, int) and min_samples > 0,
            'min_samples_invalid', min_samples)
    before_sessions, before_outcomes = _load_side(before_doc, before_label)
    after_sessions, after_outcomes = _load_side(after_doc, after_label)
    before = _side(before_sessions, before_outcomes, min_samples)
    after = _side(after_sessions, after_outcomes, min_samples)

    gaps = []
    core = ('sessionSpanMs', 'attribution', 'measuredSteps')
    for name, side in (('before', before), ('after', after)):
        for metric in core:
            block = side['metrics'][metric]
            if block['status'] == 'insufficient_evidence':
                gaps.append('%s.%s:%s' % (name, metric, block['reason']))
        acceptance = side['metrics']['firstAcceptance']
        # 'not_provided' is optional evidence and never blocks; provided but
        # unverifiable outcomes are a real gap.
        if acceptance['status'] == 'insufficient_evidence':
            gaps.append('%s.firstAcceptance:%s'
                        % (name, acceptance['reason']))
    b_roots = set(before['clockSources'])
    a_roots = set(after['clockSources'])
    # Comparable only when each side resolved to exactly one clock-source
    # root and the roots intersect: an empty or mixed root set cannot prove
    # the two sides measured wall time the same way.
    timed_comparable = (len(b_roots) == 1 and len(a_roots) == 1
                        and bool(b_roots & a_roots))
    if not timed_comparable:
        gaps.append('clock_sources_incomparable:before=%s after=%s'
                    % (sorted(b_roots) or 'none',
                       sorted(a_roots) or 'none'))
    delta = _delta(before, after, timed_comparable=timed_comparable)
    status = 'insufficient_evidence' if gaps else 'compared'
    return {
        'schemaVersion': COMPARE_SCHEMA_VERSION,
        'status': status,
        'minSamples': min_samples,
        'before': dict({'label': before_label}, **before),
        'after': dict({'label': after_label}, **after),
        'clockSourcesComparable': timed_comparable,
        'delta': delta or None,
        'gaps': gaps,
    }


def _fmt(value, digits=1):
    if value is None:
        return 'n/a'
    if isinstance(value, float):
        return ('%.*f' % (digits, value)).rstrip('0').rstrip('.')
    return str(value)


def render_text(report):
    """Human-readable summary of a compare() report."""
    lines = ['status: %s' % report['status']]
    for side_name in ('before', 'after'):
        side = report[side_name]
        span = side['metrics']['sessionSpanMs']
        steps = side['metrics']['measuredSteps']
        attr = side['metrics']['attribution']
        acc = side['metrics']['firstAcceptance']
        lines.append('%s (%s): sessions=%d outcomes=%d clocks=%s'
                     % (side_name, side['label'], side['sessions'],
                        side['outcomeRecords'],
                        ','.join(side['clockSources']) or 'none'))
        lines.append('  sessionSpanMs p50=%s p90=%s samples=%d (%s)'
                     % (_fmt(span.get('p50')), _fmt(span.get('p90')),
                        span.get('samples', 0), span['status']))
        lines.append('  measuredSteps p50=%s samples=%d (%s)'
                     % (_fmt(steps.get('p50')), steps.get('samples', 0),
                        steps['status']))
        if isinstance(attr.get('share'), dict):
            shares = ' '.join('%s=%.1f%%' % (b, attr['share'][b] * 100.0)
                              for b in ALL_BUCKETS)
        else:
            shares = 'n/a'
        lines.append('  attribution samples=%d share[%s] (%s)'
                     % (attr.get('samples', 0), shares, attr['status']))
        lines.append('  firstAcceptance rate=%s accepted=%s/%s (%s)'
                     % (_fmt(acc.get('rate')), acc.get('accepted'),
                        acc.get('total'), acc['status']))
    delta = report.get('delta')
    if delta:
        lines.append('delta (after - before):')
        for key in ('sessionSpanMs', 'measuredSteps'):
            for quantile, change in (delta.get(key) or {}).items():
                lines.append('  %s.%s delta=%s (%s%%)'
                             % (key, quantile, _fmt(change.get('delta')),
                                _fmt(change.get('deltaPct'))))
        for bucket, change in (delta.get('attributionShare')
                               or {}).items():
            lines.append('  attributionShare.%s delta=%.2fpt'
                         % (bucket, change['deltaShare'] * 100.0))
        rate = (delta.get('firstAcceptanceRate') or {}).get('deltaShare')
        if rate is not None:
            lines.append('  firstAcceptanceRate delta=%.2fpt'
                         % (rate * 100.0))
    if report['gaps']:
        lines.append('gaps: ' + '; '.join(report['gaps']))
    return '\n'.join(lines)


def _read_json(path):
    if path == '-':
        return json.load(sys.stdin)
    with open(path, 'r', encoding='utf-8') as handle:
        return json.load(handle)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--before', required=True,
                        help='JSON file with the baseline session set '
                             '("-" reads stdin)')
    parser.add_argument('--after', required=True,
                        help='JSON file with the comparison session set')
    parser.add_argument('--min-samples', type=int,
                        default=DEFAULT_MIN_SAMPLES,
                        help='minimum contributing samples per metric '
                             '(default %(default)s)')
    parser.add_argument('--label-before', default='before')
    parser.add_argument('--label-after', default='after')
    parser.add_argument('--format', choices=('json', 'text'),
                        default='json')
    args = parser.parse_args(argv)
    try:
        report = compare(_read_json(args.before), _read_json(args.after),
                         min_samples=args.min_samples,
                         before_label=args.label_before,
                         after_label=args.label_after)
        if args.format == 'text':
            print(render_text(report))
        else:
            print(json.dumps(report, ensure_ascii=False, indent=2,
                             sort_keys=True))
        return 0
    except (lifecycle.LifecycleError, OSError, ValueError,
            TypeError, KeyError) as error:
        code = getattr(error, 'code', None) or type(error).__name__
        output = {'ok': False,
                  'error': {'code': code, 'message': str(error)}}
        print(json.dumps(output, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
