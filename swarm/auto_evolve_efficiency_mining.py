"""Stage-one deterministic task-efficiency pre-filter (issue #638).

Read-only, standard library only, no model calls. It turns the normalized trace
steps already produced by ``auto_evolve_efficiency_collect`` into one *task
brief* per bound taskKey: which test invocations repeated, how much wall time a
replay would have saved at minimum, which phase each call belonged to, and which
coverage gaps keep a number from being measured.

The brief is an internal artifact. It is not a candidate, it is not published,
and it carries no transcript text: command keys are sanitized (absolute paths
become ``<path>``) before they can reach a judge or ``latest.json``.

Two rules keep the numbers honest:

* waste is a **lower bound**: only repeated occurrences whose duration was
  measured (``detail.durationMs``) are summed. A duration estimated from the
  gap to the next recorded step is reported separately and never counted in
  ``wasteMsLow``.
* phase attribution is explicit first (a ``checkpoint:<name>`` marker in the
  call itself or an earlier call of the same attempt), then inherited within
  that attempt, otherwise ``unknown``. Every occurrence records its basis.
"""

import hashlib
import json
import re

MINING_SCHEMA_VERSION = 'efficiency-mining/1'
MECHANISM = 'redundant_test_execution'
DEFAULT_THRESHOLD_MS = 120_000
DEFAULT_TOP_N = 10
MAX_EVIDENCE = 8
MAX_COMMAND = 400
CONFIDENCE = ('high', 'medium', 'low')

_CHECKPOINT = re.compile(r'checkpoint[-:_\s]+(plan-gate|milestone|stuck-scope|pre-delivery)')
#: An absolute path in a command string. The lead character is kept so `--x=/a/b`
#: keeps its `=`, and the match stops before shell syntax that is not path text.
_ABS_PATH = re.compile(r'(?P<lead>^|[\s"\'=(])/(?P<rest>[^\s"\'|;&<>)]+)')
_LOG_REDIRECT = re.compile(r'\s(?:\d?>>?|&>)\s*\S+')
_LOG_FLAG = re.compile(r'\s--log(?:=|\s+)\S+')
_MODULES_FLAG = re.compile(r'(?:^|\s)--modules(?=\s|$)((?:\s+[^\s-]\S*)*)')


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


def command_family(command):
    """Grouping key: sanitized command minus output plumbing.

    Two runs of the same suite differ by their log redirection or ``--log``
    path; those are plumbing, not different work. ``--modules`` values are
    sorted so selection order does not split one selection into two families.
    """
    text = sanitize_command(command)
    if text is None:
        return None
    text = _LOG_REDIRECT.sub('', text)
    text = _LOG_FLAG.sub('', text)

    def sorted_modules(match):
        names = sorted(match.group(1).split())
        return ' --modules' + ''.join(' ' + name for name in names)

    text = _MODULES_FLAG.sub(sorted_modules, text)
    return re.sub(r'\s+', ' ', text).strip()


def module_selection(command):
    """Modules named by ``--modules`` in this command, as written (sanitized)."""
    text = sanitize_command(command)
    if text is None:
        return []
    match = _MODULES_FLAG.search(text)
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
            family = command_family(command)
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


def _brief_for(task_key, documents, threshold_ms):
    calls = [call for doc in documents for call in _occurrences(doc)]
    if not calls:
        return None
    grouped = {}
    for call in calls:
        grouped.setdefault((call['family'], call['scope']), []).append(call)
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
    if not groups or waste_high < threshold_ms:
        return None
    primary = documents[0].get('task') or {}
    stamps = [group['lastAt'] for group in groups
              if isinstance(group['lastAt'], (int, float))]
    return {
        'schemaVersion': MINING_SCHEMA_VERSION,
        'taskKey': task_key,
        'issue': primary.get('issue'),
        'repo': primary.get('repo'),
        'baselineSha': primary.get('baselineSha'),
        'observedAt': max(stamps) if stamps else None,
        'attemptIds': sorted({call['attemptId'] for call in calls
                              if call['attemptId']}),
        'thresholdMs': threshold_ms,
        'wasteMsLow': waste_low,
        'wasteMsHigh': waste_high,
        'groups': groups,
        'coverage': _coverage(calls),
    }


def build_briefs(documents, *, threshold_ms=DEFAULT_THRESHOLD_MS, top_n=None):
    """Grouped trace docs -> task briefs sorted by descending lower-bound waste."""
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
        brief = _brief_for(task_key, docs, threshold_ms)
        if brief is not None:
            briefs.append(brief)
    briefs.sort(key=lambda brief: (-brief['wasteMsLow'], -brief['wasteMsHigh'],
                                   brief['taskKey']))
    return briefs[:top_n] if isinstance(top_n, int) and top_n > 0 else briefs


def judge_input(briefs):
    """The only thing stage two may send to a model: sanitized brief fields."""
    return {'mechanism': MECHANISM,
            'briefs': [{'taskKey': brief['taskKey'],
                        'issue': brief['issue'],
                        'wasteMsLow': brief['wasteMsLow'],
                        'wasteMsHigh': brief['wasteMsHigh'],
                        'coverage': brief['coverage'],
                        'groups': [{key: group[key] for key in
                                    ('family', 'scope', 'count', 'phases',
                                     'duplicateMeasuredMs',
                                     'duplicateEstimatedMs',
                                     'overlapSuspected', 'overlapModules',
                                     'archiveRepeat')}
                                   for group in brief['groups']]}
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


def finding_signature(finding):
    site = finding.get('site') or {}
    payload = json.dumps([MECHANISM,
                          [site.get('commandFamily') or ''],
                          sorted(site.get('modules') or [])],
                         ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    return hashlib.sha256(payload.encode('utf-8')).hexdigest()


def _match_group(brief, family):
    for group in brief.get('groups') or []:
        if group.get('family') == family:
            return group
    return None


def validate_findings(reply, briefs, trace_ids):
    """Judge reply -> (findings, rejected).

    The judge may only name a taskKey and a command family it was shown. The
    waste figures, phase span and evidence references are then taken from the
    deterministic brief, never from the model: a finding can add a semantic
    judgement, it cannot invent a number or an evidence pointer. A site that
    matches no supplied group, or evidence that does not resolve, rejects the
    finding whole — it is never downgraded to an observation.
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
        if raw.get('mechanism') != MECHANISM:
            rejected.append({'position': position, 'reason': 'mechanism_not_allowed'})
            continue
        site = raw.get('site') if isinstance(raw.get('site'), dict) else {}
        family = sanitize_command(site.get('commandFamily'))
        group = _match_group(brief, family) if family else None
        if group is None:
            rejected.append({'position': position, 'reason': 'site_not_in_brief'})
            continue
        known = trace_ids.get(task_key) or set()
        refs = sorted({'trace:%s' % item['traceId']
                       for item in group.get('evidence') or []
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
        finding = {
            'taskKey': task_key,
            'issue': brief.get('issue'),
            'mechanism': MECHANISM,
            'location': 'auto-evolve.%s' % MECHANISM,
            'site': {'commandFamily': group['family'],
                     'modules': list(group.get('overlapModules') or [])},
            'wasteMsLow': group['duplicateMeasuredMs'],
            'wasteMsHigh': (group['duplicateMeasuredMs']
                            + group['duplicateEstimatedMs']),
            'phaseSpan': list(group.get('phases') or []),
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
    candidate = {
        'kind': 'efficiency',
        'outcome': (row or {}).get('outcome'),
        'taskKey': finding['taskKey'],
        'attemptId': (brief.get('attemptIds') or [None])[0],
        'case': 'mining:%s' % finding['signature'],
        'mechanism': MECHANISM,
        'detector': 'task_efficiency_mining',
        'detectorVersion': MINING_SCHEMA_VERSION,
        'location': finding['location'],
        'signature': finding['signature'],
        'repo': task.get('repo') or brief.get('repo'),
        'observedBaselineSha': task.get('baselineSha') or brief.get('baselineSha'),
        'reproducibleOnBaseline': None,
        'origin': (meta or {}).get('origin'),
        'sourceIssueAutoDiscovered': False,
        'avoidableMs': finding['wasteMsLow'],
        'observedAt': brief.get('observedAt'),
        'observationGap': bool((brief.get('coverage') or {}).get('missing')),
        'evidenceRefs': list(finding['evidenceRefs']),
        'mining': {'schemaVersion': MINING_SCHEMA_VERSION,
                   'wasteMsLow': finding['wasteMsLow'],
                   'wasteMsHigh': finding['wasteMsHigh'],
                   'confidence': finding['confidence'],
                   'phaseSpan': finding['phaseSpan'],
                   'rationale': finding['rationale'],
                   'basis': 'measured_lower_bound'},
    }
    return candidate
