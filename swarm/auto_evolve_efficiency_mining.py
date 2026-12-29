"""Stage-one deterministic task-efficiency pre-filter (issues #638, #682).

Read-only, standard library only, no model calls. It turns the normalized trace
steps already produced by ``auto_evolve_efficiency_collect`` — plus the
observation-layer detector results already computed for the same traces — into
one *task brief* per bound taskKey: which test invocations repeated, which
poll/sleep/low-output/failure signals the observers recorded, how much wall
time a replay would have saved at minimum, and which coverage gaps keep a
number from being measured.

The brief is an internal artifact. It is not a candidate, it is not published,
and it carries no transcript text: command keys are sanitized (absolute paths
become ``<path>``) before they can reach a judge or ``latest.json``.

Two rules keep the numbers honest:

* waste is a **lower bound**: only durations that were measured are summed in
  ``wasteMsLow``. A duration estimated from the gap to the next recorded step
  is reported separately and never counted in ``wasteMsLow``.
* phase attribution is explicit first (a ``checkpoint:<name>`` marker in the
  call itself or an earlier call of the same attempt), then inherited within
  that attempt, otherwise ``unknown``. Every test occurrence records its
  basis; observation signals stay phase-free.

Signal vocabulary is a controlled whitelist (``MECHANISMS``): the judge may
only attribute a brief to one of these mechanisms, and validation attaches
every figure from the deterministic brief — the model adds a semantic
judgement, never a number or an evidence pointer.
"""

import hashlib
import json
import re

import auto_evolve_efficiency_detect as eff_detect

MINING_SCHEMA_VERSION = 'efficiency-mining/2'
MECHANISM = 'redundant_test_execution'
EXCESSIVE_POLLING = 'excessive_polling'
EXPLICIT_SLEEP_WAIT = 'explicit_sleep_wait'
BLOCKING_LOW_OUTPUT = 'blocking_low_output_command'
REPEATED_COMMAND_FAILURE = 'repeated_command_failure'
MECHANISMS = frozenset({
    MECHANISM, EXCESSIVE_POLLING, EXPLICIT_SLEEP_WAIT,
    BLOCKING_LOW_OUTPUT, REPEATED_COMMAND_FAILURE,
})
DEFAULT_THRESHOLD_MS = 120_000
DEFAULT_TOP_N = 10
MAX_EVIDENCE = 8
MAX_SIGNALS = 8
MAX_COMMAND = 400
DAY_MS = 86_400_000
CONFIDENCE = ('high', 'medium', 'low')

#: long_session_span segment causes that feed the brief, mapped to the
#: whitelist mechanism the judge may attribute them to. Causes outside this
#: map (provider_retry_wait, delegated_agent_wait, model_or_unattributed,
#: permission_request, unexplained_duration) stay report-only.
_CAUSE_MECHANISMS = {
    'poll_series': EXCESSIVE_POLLING,
    'explicit_sleep_wait': EXPLICIT_SLEEP_WAIT,
    'long_low_output': BLOCKING_LOW_OUTPUT,
}
#: Cluster granularity for observation signals whose site is a wait/poll
#: pattern rather than one command: the tool family, not the object polled.
_TOOL_FAMILY = {
    EXCESSIVE_POLLING: 'poll_wait',
    EXPLICIT_SLEEP_WAIT: 'sleep_wait',
}

_CHECKPOINT = re.compile(r'checkpoint[-:_\s]+(plan-gate|milestone|stuck-scope|pre-delivery)')
#: An absolute path in a command string. The lead character is kept so `--x=/a/b`
#: keeps its `=`, and the match stops before shell syntax that is not path text.
_ABS_PATH = re.compile(r'(?P<lead>^|[\s"\'=(])/(?P<rest>[^\s"\'|;&<>)]+)')
_LOG_REDIRECT = re.compile(r'\s(?:\d?>>?|&>)\s*\S+')
_LOG_FLAG = re.compile(r'\s--log(?:=|\s+)\S+')
_MODULE = r'[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*(?=$|[\s;&|<>()])'
_MODULES_FLAG = re.compile(r'(?:^|\s)--modules(?=\s|$)((?:[ \t]+' + _MODULE + r')*)')
_RANGE = re.compile(r'(--range(?:\s+|=))(?:[0-9a-fA-F]{40}|HEAD~\d+)(?=$|[\s;&|<>])')
_TEST_RUNNER = re.compile(r'(?:^|[\s/;&|])run_(?:offline|blast)\.sh(?=$|[\s;&|<>])')


def _positive_int(value):
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if value > 0 else None


def sanitize_command(command):
    """Command text with absolute paths replaced by ``<path>``; None stays None."""
    if not isinstance(command, str) or not command.strip():
        return None
    text = _ABS_PATH.sub(lambda m: m.group('lead') + '<path>', command)
    return re.sub(r'\s+', ' ', text).strip()[:MAX_COMMAND]


def command_family(command, *, normalize_range=True):
    """Grouping key: sanitized command minus output plumbing.

    Two runs of the same suite differ by their log redirection or ``--log``
    path; those are plumbing, not different work. ``--modules`` values are
    sorted so selection order does not split one selection into two families.
    """
    text = sanitize_command(command)
    if text is None:
        return None
    if normalize_range:
        text = _RANGE.sub(r'\g<1><ref>', text)
    text = _LOG_REDIRECT.sub('', text)
    text = _LOG_FLAG.sub('', text)

    def sorted_modules(match):
        names = sorted(match.group(1).split())
        return ' --modules' + ''.join(' ' + name for name in names)

    text = _MODULES_FLAG.sub(sorted_modules, text)
    return re.sub(r'\s+', ' ', text).strip()


def module_selection(command):
    """Modules named by ``--modules`` in this command, as written (sanitized)."""
    if not isinstance(command, str):
        return []
    match = _MODULES_FLAG.search(command, 0, MAX_COMMAND)
    return sorted(match.group(1).split()) if match else []


def phase_marker(command):
    """The checkpoint phase a command explicitly names, or None."""
    text = sanitize_command(command)
    if text is None:
        return None
    match = _CHECKPOINT.search(text)
    return match.group(1) if match else None


def _attempt_steps(attempt):
    steps = [step for step in attempt.get('steps') or [] if isinstance(step, dict)]
    return sorted(steps, key=lambda step: (step.get('seq') if isinstance(
        step.get('seq'), int) else 0))


def _next_at(steps, position):
    at = steps[position].get('at')
    if not isinstance(at, (int, float)) or isinstance(at, bool):
        return None
    for following in steps[position + 1:]:
        later = following.get('at')
        if isinstance(later, (int, float)) and not isinstance(later, bool) and later > at:
            return later
    return None


def _occurrences(doc):
    """Every test-kind call with its duration basis, phase and evidence pointer."""
    trace_id = doc.get('traceId')
    found = []
    for attempt in doc.get('attempts') or []:
        if not isinstance(attempt, dict):
            continue
        attempt_id = attempt.get('attemptId')
        steps = _attempt_steps(attempt)
        phase, basis = 'unknown', 'unknown'
        for position, step in enumerate(steps):
            detail = step.get('detail') if isinstance(step.get('detail'), dict) else {}
            command = detail.get('command')
            marker = phase_marker(command) if isinstance(command, str) else None
            if marker is not None:
                phase, basis = marker, 'explicit'
            if step.get('kind') != 'tool' or not isinstance(command, str):
                continue
            scope = detail.get('testScope')
            if scope not in ('full', 'targeted'):
                continue
            # Distinct baselines within a task need not select the same tests.
            family = command_family(command, normalize_range=False)
            if family is None:
                continue
            call_basis = ('explicit' if marker is not None
                          else 'inherited' if phase != 'unknown' else 'unknown')
            duration = _positive_int(detail.get('durationMs'))
            duration_basis = 'measured' if duration is not None else None
            if duration is None:
                later = _next_at(steps, position)
                at = step.get('at')
                if (isinstance(at, (int, float)) and not isinstance(at, bool)
                        and later is not None):
                    duration, duration_basis = int(later - at), 'estimated'
            call_at = step.get('at') if isinstance(step.get('at'), (int, float)) \
                and not isinstance(step.get('at'), bool) else None
            found.append({
                'traceId': trace_id,
                'attemptId': attempt_id,
                'seq': step.get('seq'),
                'at': call_at,
                'command': sanitize_command(command),
                # Absolute executable paths become <path> during sanitization.
                'testRunner': bool(_TEST_RUNNER.search(command)),
                'family': family,
                'scope': scope,
                'modules': module_selection(command),
                'phase': phase,
                'phaseBasis': call_basis,
                'durationMs': duration,
                'durationBasis': duration_basis,
                'exitCode': detail.get('exitCode'),
            })
    found.sort(key=lambda item: (item['at'] if item['at'] is not None else float('inf'),
                                 item['seq'] if isinstance(item['seq'], int) else 0))
    return found


def _group_facts(calls, *, task_blast, task_modules):
    ordered = sorted(calls, key=lambda item: (item['at'] if item['at'] is not None
                                              else float('inf'),
                                              item['seq'] if isinstance(item['seq'], int) else 0))
    duplicates = ordered[1:]
    measured = sum(item['durationMs'] for item in duplicates
                   if item['durationBasis'] == 'measured')
    estimated = sum(item['durationMs'] for item in duplicates
                    if item['durationBasis'] == 'estimated')
    phases = sorted({item['phase'] for item in ordered})
    return {
        'command': ordered[0]['command'],
        'testRunner': all(item['testRunner'] for item in ordered),
        'family': ordered[0]['family'],
        'scope': ordered[0]['scope'],
        'count': len(ordered),
        'firstAt': ordered[0]['at'],
        'lastAt': ordered[-1]['at'],
        'phases': phases,
        'duplicateMeasuredMs': measured,
        'duplicateEstimatedMs': estimated,
        'exitVerdicts': sum(1 for item in ordered if item['exitCode'] is not None),
        'missingExitVerdicts': sum(1 for item in ordered if item['exitCode'] is None),
        # A blast run cannot state its selected modules in the command, so an
        # earlier explicit --modules selection can only make overlap suspected.
        'overlapSuspected': bool(task_blast and task_modules),
        'overlapModules': list(task_modules),
        'archiveRepeat': any(item['phase'] == 'pre-delivery' for item in duplicates),
        'evidence': [{'traceId': item['traceId'], 'attemptId': item['attemptId'],
                      'seq': item['seq'], 'at': item['at'], 'phase': item['phase'],
                      'phaseBasis': item['phaseBasis']}
                     for item in ordered[:MAX_EVIDENCE]],
    }


def _coverage(calls):
    measured = sum(1 for item in calls if item['durationBasis'] == 'measured')
    estimated = sum(1 for item in calls if item['durationBasis'] == 'estimated')
    verdicts = sum(1 for item in calls if item['exitCode'] is not None)
    missing = []
    if measured + estimated < len(calls):
        missing.append('duration')
    if verdicts < len(calls):
        missing.append('exitVerdict')
    return {'testCalls': len(calls), 'measuredDuration': measured,
            'estimatedDuration': estimated,
            'withoutDuration': len(calls) - measured - estimated,
            'withExitVerdict': verdicts, 'missing': missing}


def _step_index(doc):
    """(attemptId, seq) -> step for resolving detector segment references."""
    index = {}
    for attempt in doc.get('attempts') or []:
        if not isinstance(attempt, dict):
            continue
        attempt_id = attempt.get('attemptId')
        for step in attempt.get('steps') or []:
            if not isinstance(step, dict):
                continue
            seq = step.get('seq')
            if isinstance(seq, int) and not isinstance(seq, bool):
                index[(attempt_id, seq)] = step
    return index


def _step_command(step):
    detail = step.get('detail') if isinstance(step.get('detail'), dict) else {}
    command = detail.get('command')
    return command if isinstance(command, str) else None


def _signal_family(mechanism, command, tool, obj):
    """The judge-facing normalized site key for one observation occurrence."""
    family = command_family(command) if command else None
    if family is not None:
        return family
    if mechanism == EXCESSIVE_POLLING:
        if obj is not None:
            text = sanitize_command(str(obj))
            if text:
                return 'poll:' + text
        name = (tool or '').strip().lower()
        return 'poll:' + (name or 'unknown')
    name = (tool or '').strip().lower()
    return 'tool:' + name if name else 'wait:unknown'


def _observation_signals(doc, result, repeated_families):
    """long_session_span segments -> per-occurrence signal dicts.

    Only causes in ``_CAUSE_MECHANISMS`` are mined; waste is the segment's
    measured ``durationMs`` (interval-derived, never estimated). A
    ``long_low_output`` segment whose command family is already counted as
    redundant test execution is skipped so one call cannot feed two
    mechanisms' lower bounds.
    """
    if not isinstance(result, dict) or result.get('status') != 'observed':
        return []
    trace_id = doc.get('traceId')
    index = _step_index(doc)
    found = []
    for entry in result.get('candidates') or []:
        if not isinstance(entry, dict):
            continue
        attempt_id = entry.get('attemptId')
        for segment in entry.get('segments') or []:
            if not isinstance(segment, dict):
                continue
            mechanism = _CAUSE_MECHANISMS.get(segment.get('cause'))
            if mechanism is None:
                continue
            duration = segment.get('durationMs')
            if (isinstance(duration, bool)
                    or not isinstance(duration, (int, float))
                    or duration <= 0):
                continue
            seq = segment.get('seq')
            if not isinstance(seq, int) or isinstance(seq, bool):
                seq = segment.get('firstSeq')
            step = index.get((attempt_id, seq)) if isinstance(seq, int) \
                and not isinstance(seq, bool) else None
            command = segment.get('command')
            if not isinstance(command, str):
                command = _step_command(step) if step else None
            tool = segment.get('tool') or (step or {}).get('tool')
            if mechanism == BLOCKING_LOW_OUTPUT:
                scope = ((step or {}).get('detail') or {}).get('testScope') \
                    if isinstance((step or {}).get('detail'), dict) else None
                if scope in ('full', 'targeted'):
                    family = command_family(command, normalize_range=False) \
                        if command else None
                    if family in repeated_families:
                        continue
            family = _signal_family(mechanism, command, tool,
                                     segment.get('object'))
            if family is None:
                continue
            at = (step or {}).get('at')
            found.append({
                'traceId': trace_id,
                'attemptId': attempt_id,
                'seq': seq if isinstance(seq, int)
                and not isinstance(seq, bool) else None,
                'at': at if isinstance(at, (int, float))
                and not isinstance(at, bool) else None,
                'mechanism': mechanism,
                'family': family,
                'command': sanitize_command(command) if command else None,
                'toolFamily': _TOOL_FAMILY.get(mechanism, family),
                'durationMs': int(duration),
                'durationBasis': 'measured',
                'repeat': True,
                'detail': ({'polls': segment.get('polls')}
                           if mechanism == EXCESSIVE_POLLING
                           and isinstance(segment.get('polls'), int) else {}),
            })
    return found


def _failure_occurrences(doc):
    """Consecutive same-family nonzero-exit tool calls -> failure signals.

    Within one attempt, command-bearing tool steps form a sequence; a run of
    >= 2 consecutive failures of one command family is a retry loop. Only the
    repeats after the first failure carry waste (the first failure is the
    signal, not the waste), and only measured durations enter the lower
    bound — the same rule as test repetition.
    """
    trace_id = doc.get('traceId')
    found = []
    for attempt in doc.get('attempts') or []:
        if not isinstance(attempt, dict):
            continue
        attempt_id = attempt.get('attemptId')
        steps = _attempt_steps(attempt)
        run = []

        def close():
            nonlocal run
            if len(run) >= 2:
                for index, item in enumerate(run):
                    item['repeat'] = index > 0
                found.extend(run)
            run = []

        for position, step in enumerate(steps):
            if step.get('kind') != 'tool':
                continue
            detail = step.get('detail') if isinstance(step.get('detail'), dict) \
                else {}
            command = detail.get('command')
            if not isinstance(command, str):
                continue
            family = command_family(command)
            if family is None:
                continue
            exit_code = detail.get('exitCode')
            failed = isinstance(exit_code, int) \
                and not isinstance(exit_code, bool) and exit_code != 0
            if not failed:
                close()
                continue
            duration = _positive_int(detail.get('durationMs'))
            duration_basis = 'measured' if duration is not None else None
            if duration is None:
                later = _next_at(steps, position)
                at = step.get('at')
                if (isinstance(at, (int, float)) and not isinstance(at, bool)
                        and later is not None):
                    duration, duration_basis = int(later - at), 'estimated'
            call_at = step.get('at') if isinstance(step.get('at'), (int, float)) \
                and not isinstance(step.get('at'), bool) else None
            if run and run[-1]['family'] != family:
                close()
            run.append({
                'traceId': trace_id,
                'attemptId': attempt_id,
                'seq': step.get('seq'),
                'at': call_at,
                'mechanism': REPEATED_COMMAND_FAILURE,
                'family': family,
                'command': sanitize_command(command),
                'toolFamily': family,
                'exitCode': exit_code,
                'durationMs': duration,
                'durationBasis': duration_basis,
                'repeat': False,
            })
        close()
    return found


def _aggregate_signals(occurrences):
    """Per-occurrence signals -> brief signal groups keyed (mechanism, family)."""
    grouped = {}
    for item in occurrences:
        key = (item['mechanism'], item['family'])
        group = grouped.get(key)
        if group is None:
            group = grouped[key] = {
                'mechanism': item['mechanism'],
                'family': item['family'],
                'toolFamily': item.get('toolFamily') or item['family'],
                'command': item.get('command'),
                'count': 0, 'wasteMsLow': 0, 'wasteMsHigh': 0,
                'firstAt': None, 'lastAt': None, 'phases': [],
                'detail': {}, 'evidence': [],
                '_exitCodes': set(), '_polls': 0,
            }
        group['count'] += 1
        # Only repeats carry waste: failure runs mark their first occurrence
        # repeat=False; observation occurrences are always repeats of the
        # wait/poll pattern the segment already measured.
        if item.get('repeat', True):
            waste = item.get('durationMs') or 0
            if item.get('durationBasis') == 'measured':
                group['wasteMsLow'] += waste
                group['wasteMsHigh'] += waste
            else:
                group['wasteMsHigh'] += waste
        at = item.get('at')
        if isinstance(at, (int, float)) and not isinstance(at, bool):
            group['firstAt'] = at if group['firstAt'] is None \
                else min(group['firstAt'], at)
            group['lastAt'] = at if group['lastAt'] is None \
                else max(group['lastAt'], at)
        if len(group['evidence']) < MAX_EVIDENCE:
            group['evidence'].append({
                'traceId': item.get('traceId'),
                'attemptId': item.get('attemptId'),
                'seq': item.get('seq'), 'at': item.get('at')})
        if item['mechanism'] == REPEATED_COMMAND_FAILURE:
            if item.get('exitCode') is not None:
                group['_exitCodes'].add(item['exitCode'])
        elif item['mechanism'] == EXCESSIVE_POLLING:
            polls = (item.get('detail') or {}).get('polls')
            if isinstance(polls, int) and not isinstance(polls, bool):
                group['_polls'] += polls
    signals = []
    for group in grouped.values():
        detail = {}
        if group['_exitCodes']:
            detail['exitCodes'] = sorted(group['_exitCodes'])
        if group['_polls']:
            detail['polls'] = group['_polls']
        group['detail'] = detail
        group.pop('_exitCodes')
        group.pop('_polls')
        signals.append(group)
    signals.sort(key=lambda group: (-group['wasteMsLow'], -group['wasteMsHigh'],
                                    group['mechanism'], group['family']))
    return signals[:MAX_SIGNALS]


def _brief_for(task_key, documents, threshold_ms, detections):
    calls = [call for doc in documents for call in _occurrences(doc)]
    repeated_families = set()
    grouped = {}
    for call in calls:
        grouped.setdefault((call['family'], call['scope']), []).append(call)
    for _, members in grouped.items():
        if len(members) >= 2:
            repeated_families.add(members[0]['family'])
    occurrences = []
    for doc in documents:
        trace_id = doc.get('traceId')
        result = (detections or {}).get(trace_id) or {}
        span = result.get(eff_detect.LONG_SESSION_SPAN) or {}
        occurrences.extend(_observation_signals(doc, span, repeated_families))
        occurrences.extend(_failure_occurrences(doc))
    if not calls and not occurrences:
        return None
    task_blast = any('run_blast.sh' in (call['command'] or '') for call in calls)
    task_modules = sorted({name for call in calls for name in call['modules']})
    groups = []
    waste_low = waste_high = 0
    for _, members in sorted(grouped.items()):
        if len(members) < 2:
            continue
        facts = _group_facts(members, task_blast=task_blast,
                             task_modules=task_modules)
        waste_low += facts['duplicateMeasuredMs']
        waste_high += facts['duplicateMeasuredMs'] + facts['duplicateEstimatedMs']
        groups.append(facts)
    signals = _aggregate_signals(occurrences)
    for signal in signals:
        waste_low += signal['wasteMsLow']
        waste_high += signal['wasteMsHigh']
    if waste_high < threshold_ms:
        return None
    primary = documents[0].get('task') or {}
    stamps = [group['lastAt'] for group in groups
              if isinstance(group['lastAt'], (int, float))]
    stamps += [signal['lastAt'] for signal in signals
               if isinstance(signal['lastAt'], (int, float))]
    stamps += [item['at'] for item in occurrences
               if isinstance(item.get('at'), (int, float))]
    return {
        'schemaVersion': MINING_SCHEMA_VERSION,
        'taskKey': task_key,
        'issue': primary.get('issue'),
        'repo': primary.get('repo'),
        'baselineSha': primary.get('baselineSha'),
        'observedAt': max(stamps) if stamps else None,
        'attemptIds': sorted({call['attemptId'] for call in calls
                              if call['attemptId']}
                             | {item['attemptId'] for item in occurrences
                                if item.get('attemptId')}),
        'thresholdMs': threshold_ms,
        'wasteMsLow': waste_low,
        'wasteMsHigh': waste_high,
        'groups': groups,
        'signals': signals,
        'coverage': _coverage(calls),
    }


def _in_window(brief, window_days, at):
    """A brief competes for top-N only with in-window observation activity."""
    if not window_days or not isinstance(at, (int, float)) \
            or isinstance(at, bool):
        return True
    observed = brief.get('observedAt')
    if not isinstance(observed, (int, float)) or isinstance(observed, bool):
        return False
    return at - window_days * DAY_MS < observed <= at


def build_briefs(documents, *, threshold_ms=DEFAULT_THRESHOLD_MS, top_n=None,
                 detections=None, window_days=None, at=None):
    """Grouped trace docs -> task briefs sorted by descending lower-bound waste.

    ``detections`` maps traceId -> the row's ``efficiencyDetections`` dict
    (long_session_span observer output). ``window_days``/``at`` (epoch ms)
    restrict top-N competition to tasks observed inside the rolling window;
    both default off so direct callers keep the unwindowed behaviour.
    """
    by_task = {}
    for doc in documents or []:
        if not isinstance(doc, dict):
            continue
        task_key = (doc.get('task') or {}).get('taskKey')
        if not isinstance(task_key, str) or not task_key.strip():
            continue
        by_task.setdefault(task_key, []).append(doc)
    briefs = []
    for task_key, docs in sorted(by_task.items()):
        brief = _brief_for(task_key, docs, threshold_ms, detections)
        if brief is not None and _in_window(brief, window_days, at):
            briefs.append(brief)
    briefs.sort(key=lambda brief: (-brief['wasteMsLow'], -brief['wasteMsHigh'],
                                   brief['taskKey']))
    return briefs[:top_n] if isinstance(top_n, int) and top_n > 0 else briefs


def judge_input(briefs):
    """The only thing stage two may send to a model: sanitized brief fields."""
    return {'mechanisms': sorted(MECHANISMS),
            'briefs': [{'taskKey': brief['taskKey'],
                        'issue': brief['issue'],
                        'wasteMsLow': brief['wasteMsLow'],
                        'wasteMsHigh': brief['wasteMsHigh'],
                        'coverage': brief['coverage'],
                        'groups': [dict({'mechanism': MECHANISM}, **{
                            key: group[key] for key in
                            ('family', 'scope', 'count', 'phases',
                             'duplicateMeasuredMs',
                             'duplicateEstimatedMs',
                             'overlapSuspected', 'overlapModules',
                             'archiveRepeat')})
                                   for group in brief['groups']],
                        'signals': [{'mechanism': signal['mechanism'],
                                     'family': signal['family'],
                                     'count': signal['count'],
                                     'wasteMsLow': signal['wasteMsLow'],
                                     'wasteMsHigh': signal['wasteMsHigh'],
                                     'detail': signal.get('detail') or {}}
                                    for signal in brief.get('signals') or []]}
                       for brief in briefs]}


def _walk(value):
    """Every string/list key in a payload, for the no-absolute-path assertion."""
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _walk(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from _walk(item)


def leaks_absolute_path(payload):
    """True when a payload string still holds an absolute path."""
    for text in _walk(payload):
        if _ABS_PATH.search(text):
            return True
    return False


def _cluster_family(site):
    family = site.get('commandFamily') or ''
    if site.get('testRunner') or _TEST_RUNNER.search(family):
        return 'swarm_test_runner'
    return None


def finding_signature(finding):
    """Cluster key: (mechanism, normalized runner-or-tool family, modules)."""
    site = finding.get('site') or {}
    mechanism = finding.get('mechanism') or MECHANISM
    runner = _cluster_family(site)
    if runner:
        key = [mechanism, runner]
    else:
        key = [mechanism,
               site.get('toolFamily') or site.get('commandFamily') or '',
               sorted(site.get('modules') or [])]
    payload = json.dumps(key, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    return hashlib.sha256(payload.encode('utf-8')).hexdigest()


def _brief_entries(brief):
    """Every judge-citable (mechanism, family) site a brief offers."""
    for group in brief.get('groups') or []:
        yield {
            'mechanism': MECHANISM,
            'family': group.get('family'),
            'wasteMsLow': group.get('duplicateMeasuredMs') or 0,
            'wasteMsHigh': ((group.get('duplicateMeasuredMs') or 0)
                            + (group.get('duplicateEstimatedMs') or 0)),
            'phases': list(group.get('phases') or []),
            'evidence': group.get('evidence') or [],
            'site': {'commandFamily': command_family(group.get('command')),
                     'command': group.get('family'),
                     'testRunner': group.get('testRunner'),
                     'modules': list(group.get('overlapModules') or [])},
        }
    for signal in brief.get('signals') or []:
        yield {
            'mechanism': signal.get('mechanism'),
            'family': signal.get('family'),
            'wasteMsLow': signal.get('wasteMsLow') or 0,
            'wasteMsHigh': signal.get('wasteMsHigh') or 0,
            'phases': [],
            'evidence': signal.get('evidence') or [],
            'site': {'commandFamily': signal.get('family'),
                     'command': signal.get('command'),
                     'testRunner': False,
                     'modules': [],
                     'toolFamily': (signal.get('toolFamily')
                                    or signal.get('family'))},
        }


def _match_entry(brief, mechanism, family):
    for entry in _brief_entries(brief):
        if entry['mechanism'] == mechanism and entry['family'] == family:
            return entry
    return None


def validate_findings(reply, briefs, trace_ids):
    """Judge reply -> (findings, rejected).

    The judge may only name a taskKey, a whitelisted mechanism and a
    (mechanism, family) site it was shown. The waste figures, phase span and
    evidence references are then taken from the deterministic brief, never
    from the model: a finding can add a semantic judgement, it cannot invent
    a number or an evidence pointer. A site that matches no supplied entry,
    or evidence that does not resolve, rejects the finding whole — it is
    never downgraded to an observation.
    """
    brief_by_task = {brief['taskKey']: brief for brief in briefs}
    if not isinstance(reply, dict) or not isinstance(reply.get('findings'), list):
        return [], [{'reason': 'invalid_output'}]
    findings, rejected = [], []
    for position, raw in enumerate(reply['findings']):
        if not isinstance(raw, dict):
            rejected.append({'position': position, 'reason': 'invalid_output'})
            continue
        task_key = raw.get('taskKey')
        brief = brief_by_task.get(task_key)
        if brief is None:
            rejected.append({'position': position, 'reason': 'unknown_task'})
            continue
        mechanism = raw.get('mechanism')
        if mechanism not in MECHANISMS:
            rejected.append({'position': position, 'reason': 'mechanism_not_allowed'})
            continue
        site = raw.get('site') if isinstance(raw.get('site'), dict) else {}
        family = sanitize_command(site.get('commandFamily'))
        entry = _match_entry(brief, mechanism, family) if family else None
        if entry is None:
            rejected.append({'position': position, 'reason': 'site_not_in_brief'})
            continue
        known = trace_ids.get(task_key) or set()
        refs = sorted({'trace:%s' % item['traceId']
                       for item in entry.get('evidence') or []
                       if item.get('traceId') in known})
        if not refs:
            rejected.append({'position': position, 'reason': 'evidence_unresolvable'})
            continue
        confidence = raw.get('confidence')
        if confidence not in CONFIDENCE:
            rejected.append({'position': position, 'reason': 'confidence_invalid'})
            continue
        rationale = raw.get('rationale')
        if not isinstance(rationale, str) or not rationale.strip():
            rejected.append({'position': position, 'reason': 'rationale_missing'})
            continue
        site = dict(entry['site'])
        runner = _cluster_family(site)
        finding = {
            'taskKey': task_key,
            'issue': brief.get('issue'),
            'mechanism': mechanism,
            'location': 'auto-evolve.%s' % mechanism + ('.' + runner if runner else ''),
            'site': site,
            'wasteMsLow': entry['wasteMsLow'],
            'wasteMsHigh': entry['wasteMsHigh'],
            'phaseSpan': list(entry.get('phases') or []),
            'evidenceRefs': refs,
            'confidence': confidence,
            'rationale': rationale.strip()[:300],
            'basis': 'measured_lower_bound',
        }
        finding['signature'] = finding_signature(finding)
        findings.append(finding)
    return findings, rejected


def candidate_from_finding(finding, brief, row, meta):
    """One validated finding -> one existing-pipeline candidate (no gate bypass)."""
    task = (row or {}).get('task') or {}
    meta = meta or {}
    candidate = {
        'kind': 'efficiency',
        'outcome': (row or {}).get('outcome'),
        'taskKey': finding['taskKey'],
        'attemptId': (brief.get('attemptIds') or [None])[0],
        'case': 'mining:%s' % finding['signature'],
        'mechanism': finding['mechanism'],
        'detector': 'task_efficiency_mining',
        'detectorVersion': MINING_SCHEMA_VERSION,
        'location': finding['location'],
        'signature': finding['signature'],
        'repo': meta.get('repo') or task.get('repo') or brief.get('repo'),
        'observedBaselineSha': (meta.get('observedBaselineSha') or task.get('baselineSha')
                                or brief.get('baselineSha')),
        'reproducibleOnBaseline': None,
        'origin': meta.get('origin'),
        'sourceIssueAutoDiscovered': False,
        'avoidableMs': finding['wasteMsLow'],
        'observedAt': brief.get('observedAt'),
        'observationGap': bool((brief.get('coverage') or {}).get('missing')),
        'evidenceRefs': list(finding['evidenceRefs']),
        'mining': {'schemaVersion': MINING_SCHEMA_VERSION, 'site': finding['site'],
                   'wasteMsLow': finding['wasteMsLow'],
                   'wasteMsHigh': finding['wasteMsHigh'],
                   'confidence': finding['confidence'],
                   'phaseSpan': finding['phaseSpan'],
                   'rationale': finding['rationale'],
                   'basis': 'measured_lower_bound'},
    }
    return candidate
