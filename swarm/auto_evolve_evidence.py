"""Change, verification and review evidence for auto-evolve (AE-09).

An attempt may only reach ReadyForReview when a verification for the current
head passed. Accepted means the review accepted that head; it never implies the
change was merged, and a missing merge record stays unknown rather than false.
"""

import json
import re
from pathlib import Path

import auto_evolve_lifecycle as lifecycle
import auto_evolve_project_policy as project_policy

SHA = re.compile(r'[0-9a-f]{40}')
DIGEST = re.compile(r'[0-9a-f]{64}')
VERDICTS = frozenset({'accepted', 'rejected'})
VERIFICATION_SCOPES = frozenset({'targeted', 'full', 'unknown', 'not-applicable'})
# Explicit allowlist by location: the documentation trees plus a top-level *.md.
# Skills, profiles and generated indexes (swarm/AGENTS.md, swarm/ORIENTATION.md)
# stay code paths even when their name ends in .md.
DOCS_ONLY_ROOTS = project_policy.LEGACY_DOCS_ONLY_ROOTS
LOG_DIGEST_LIMIT = 256 * 1024 * 1024


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def _attempt(root, ref):
    rows = lifecycle.read_attempts(root, ref['taskKey'])
    row = next((item for item in rows if item['attemptId'] == ref['attemptId']), None)
    require(row is not None, 'attempt_not_found', ref['attemptId'])
    return row


def _relative(value, code):
    require(isinstance(value, str) and value and not Path(value).is_absolute()
            and all(part not in ('.', '..', '') for part in value.split('/')), code, value)
    return value


def _docs_only_path(path, policy=None):
    return project_policy.docs_only_path(path, policy)


def docs_only(changed_paths, policy=None):
    return project_policy.docs_only(changed_paths, policy)


def validate_change(value, attempt_id):
    require(isinstance(value, dict), 'change_evidence_invalid')
    worktree = value.get('worktree')
    require(isinstance(worktree, str) and Path(worktree).is_absolute(),
            'change_worktree_absolute_required')
    for field in ('baseSha', 'headSha'):
        require(isinstance(value.get(field), str) and SHA.fullmatch(value[field]),
                'change_sha_required', field)
    paths = value.get('changedPaths')
    require(isinstance(paths, list) and paths, 'change_paths_required')
    normalized_paths = []
    for item in paths:
        require(isinstance(item, dict), 'change_path_invalid')
        path = _relative(item.get('path'), 'change_path_invalid')
        digest = item.get('sha256')
        require(digest is None or (isinstance(digest, str) and DIGEST.fullmatch(digest)),
                'change_path_digest_invalid', path)
        normalized_paths.append({'path': path, **({'sha256': digest} if digest else {})})
    require(isinstance(value.get('producedAt'), (int, float))
            and not isinstance(value.get('producedAt'), bool), 'change_produced_at_required')
    producer = value.get('producer')
    require(isinstance(producer, dict) and producer.get('attemptId') == attempt_id,
            'change_producer_mismatch')
    check = value.get('worktreeCheck', 'not_checked')
    require(value.get('risk') in (None, 'low', 'medium', 'high'), 'change_risk_invalid')
    require(check in ('verified', 'mismatch', 'not_checked'), 'change_worktree_check_invalid')
    return {'worktree': worktree, 'baseSha': value['baseSha'], 'headSha': value['headSha'],
            'changedPaths': normalized_paths, 'producedAt': value['producedAt'],
            'producer': {'attemptId': attempt_id, 'agent': producer.get('agent')},
            'worktreeCheck': check, **({'risk': value['risk']} if value.get('risk') else {})}


def validate_verification(value):
    require(isinstance(value, dict), 'verification_evidence_invalid')
    require(isinstance(value.get('command'), str) and value['command'].strip(),
            'verification_command_required')
    require(isinstance(value.get('cwd'), str) and Path(value['cwd']).is_absolute(),
            'verification_cwd_absolute_required')
    started, finished = value.get('startedAt'), value.get('finishedAt')
    require(isinstance(started, (int, float)) and not isinstance(started, bool)
            and isinstance(finished, (int, float)) and not isinstance(finished, bool),
            'verification_times_required')
    require(finished >= started, 'verification_times_out_of_order')
    exit_code = value.get('exitCode')
    require(type(exit_code) is int, 'verification_exit_code_required')
    passed = value.get('passed')
    require(isinstance(passed, bool), 'verification_passed_required')
    require(passed == (exit_code == 0), 'verification_passed_contradicts_exit_code')
    require(isinstance(value.get('headSha'), str) and SHA.fullmatch(value['headSha']),
            'verification_sha_required')
    log = value.get('log')
    normalized_log = None
    if log is not None:
        require(isinstance(log, dict), 'verification_log_invalid')
        path = log.get('path')
        require(isinstance(path, str) and Path(path).is_absolute(),
                'verification_log_absolute_required')
        expected = log.get('sha256')
        require(isinstance(expected, str) and DIGEST.fullmatch(expected),
                'verification_log_digest_required')
        require(Path(path).is_file(), 'verification_log_missing', path)
        require(Path(path).stat().st_size <= LOG_DIGEST_LIMIT,
                'verification_log_too_large', path)
        require(lifecycle.digest(Path(path).read_bytes()) == expected,
                'verification_log_changed', path)
        normalized_log = {'path': path, 'sha256': expected}
    scope = value.get('scope', 'unknown')
    require(isinstance(scope, str) and scope in VERIFICATION_SCOPES, 'verification_scope_invalid')
    return {'command': value['command'], 'cwd': value['cwd'], 'startedAt': started,
            'finishedAt': finished, 'exitCode': exit_code, 'passed': passed,
            'headSha': value['headSha'], 'log': normalized_log, 'scope': scope}


def latest_verification_records(records):
    """The newest record per ``(headSha, cwd, command)``, in first-key order."""
    positions = lifecycle.latest_verification_positions(records)
    return [records[index] for index in positions]


def superseded_verification_failures(records):
    """Failed records replaced by a later pass for the same verification key."""
    positions = lifecycle.latest_verification_positions(records)
    latest = {_verification_key(records[index]): records[index]
              for index in positions}
    current = set(positions)
    superseded = []
    for index, record in enumerate(records):
        if index in current or record.get('passed') is not False:
            continue
        winner = latest.get(_verification_key(record))
        if winner is not None and winner.get('passed') is True:
            superseded.append({
                'headSha': record.get('headSha'), 'cwd': record.get('cwd'),
                'command': record.get('command'), 'scope': record.get('scope'),
                'finishedAt': record.get('finishedAt'),
                'exitCode': record.get('exitCode'),
                'supersededBy': {'finishedAt': winner.get('finishedAt'),
                                 'exitCode': winner.get('exitCode')}})
    return superseded


def _verification_key(record):
    run = record if isinstance(record, dict) else {}
    return (run.get('headSha'), run.get('cwd'), run.get('command'))


def validate_review(value):
    require(isinstance(value, dict), 'review_evidence_invalid')
    require(value.get('verdict') in VERDICTS, 'review_verdict_required')
    require(isinstance(value.get('reviewer'), str) and value['reviewer'].strip(),
            'review_reviewer_required')
    require(isinstance(value.get('reviewedHeadSha'), str)
            and SHA.fullmatch(value['reviewedHeadSha']), 'review_head_required')
    require(isinstance(value.get('at'), (int, float)) and not isinstance(value.get('at'), bool),
            'review_time_required')
    return {'verdict': value['verdict'], 'reviewer': value['reviewer'],
            'reviewedHeadSha': value['reviewedHeadSha'], 'at': value['at'],
            'notes': value.get('notes')}


def validate_merge(value):
    require(isinstance(value, dict) and isinstance(value.get('merged'), bool),
            'merge_state_required')
    pr_url = value.get('prUrl')
    if pr_url is not None:
        require(isinstance(pr_url, str) and pr_url.strip()
                and len(pr_url.strip()) <= 2048
                and pr_url.strip().startswith(('https://', 'http://')),
                'merge_pr_url_invalid')
        pr_url = pr_url.strip()
    reviewed = value.get('reviewedHeadSha')
    if reviewed is not None:
        require(isinstance(reviewed, str) and SHA.fullmatch(reviewed),
                'merge_review_head_required')
    if value['merged']:
        require(isinstance(value.get('commit'), str) and SHA.fullmatch(value['commit']),
                'merge_commit_required')
    normalized = {'merged': value['merged'], 'commit': value.get('commit'),
                  'at': value.get('at')}
    if pr_url is not None:
        normalized['prUrl'] = pr_url
    if reviewed is not None:
        normalized['reviewedHeadSha'] = reviewed
    return normalized


def _verified(task_dir, entry):
    require(isinstance(entry, dict), 'evidence_missing')
    path = Path(task_dir) / entry['path']
    require(path.is_file(), 'evidence_missing', entry['path'])
    raw = path.read_bytes()
    require(lifecycle.digest(raw) == entry.get('sha256'), 'evidence_corrupt', entry['path'])
    return json.loads(raw), entry['summary']


def _verified_attempt(root, ref):
    task_dir = root / 'ledger' / 'tasks' / ref['taskKey']
    attempt = _attempt(root, ref)
    change = attempt['evidence']['change']
    verification = attempt['evidence']['verification']
    change_value, change_summary = (_verified(task_dir, change) if change else (None, None))
    verified_runs = []
    for entry in verification:
        value, summary = _verified(task_dir, entry)
        verified_runs.append((value, summary))
    return task_dir, attempt, change_value, change_summary, verified_runs


def _effective_for_head(runs, head_sha):
    """Latest ``(value, summary)`` per verification key for ``head_sha``."""
    matching = [(index, (value, summary))
                for index, (value, summary) in enumerate(runs)
                if value.get('headSha') == head_sha]
    if not matching:
        return []
    positions = lifecycle.latest_verification_positions(
        [value for _, (value, _) in matching])
    return [matching[position][1] for position in positions]


def review_blockers(change_value, runs, policy=None):
    """Return the gate code and offending (value, summary) pairs without ledger I/O."""
    if change_value is None:
        return 'change_evidence_required', []
    effective = _effective_for_head(runs, change_value['headSha'])
    if not effective:
        return ('verification_stale' if runs else 'verification_missing'), runs
    docs = docs_only(change_value['changedPaths'], policy)
    failed = [(value, summary) for value, summary in effective
              if not lifecycle.verification_satisfied(docs, value, policy=policy)]
    return ('verification_failed' if failed else None), failed


def ready_for_review(change_value, runs, policy=None):
    code, _ = review_blockers(change_value, runs, policy)
    return code is None, code


def record_change(root, ref, value, *, at=None, policy=None):
    attempt = _attempt(root, ref)
    require(attempt['state'] in ('Running', 'Reconciling', 'Validating'),
            'change_state_not_allowed', attempt['state'])
    normalized = validate_change(value, ref['attemptId'])
    hint = project_policy.delivery_hint(normalized['changedPaths'], policy)
    lifecycle.store_evidence(root, ref, 'change', normalized,
                             {'headSha': normalized['headSha'], 'baseSha': normalized['baseSha'],
                              'worktree': normalized['worktree'],
                              **({'risk': normalized['risk']} if 'risk' in normalized else {}),
                              'changedPathCount': len(normalized['changedPaths']),
                              'docsOnly': docs_only(normalized['changedPaths'], policy),
                              'restartScope': hint['restartScope'],
                              'deliveryHint': hint}, at=at)
    if attempt['state'] != 'Validating':
        lifecycle.transition(root, ref, 'Validating', reason='development_completed',
                             evidence={'changeSha': normalized['headSha'],
                                       'developmentCompleted': True}, at=at)
    return status(root, ref['taskKey'], policy=policy)


def record_verification(root, ref, value, *, at=None, policy=None):
    attempt = _attempt(root, ref)
    require(attempt['state'] in ('Running', 'Reconciling', 'Validating'),
            'verification_state_not_allowed', attempt['state'])
    normalized = validate_verification(value)
    lifecycle.store_evidence(root, ref, 'verification', normalized,
                             {'headSha': normalized['headSha'],
                              'passed': normalized['passed'],
                              'exitCode': normalized['exitCode'],
                              'scope': normalized['scope'],
                              'command': normalized['command'],
                              'cwd': normalized['cwd'],
                              'finishedAt': normalized['finishedAt']}, at=at)
    return status(root, ref['taskKey'], policy=policy)


def submit_for_review(root, ref, *, at=None, policy=None):
    task_dir, attempt, change_value, change_summary, runs = _verified_attempt(root, ref)
    require(attempt['state'] == 'Validating', 'review_state_not_allowed', attempt['state'])
    ok, code = ready_for_review(change_value, runs, policy)
    require(ok, code or 'verification_not_passed')
    effective = _effective_for_head(runs, change_summary['headSha'])
    lifecycle.transition(root, ref, 'ReadyForReview', reason='verification_passed',
                         evidence={'changeSha': change_summary['headSha'],
                                   'verificationSha': effective[0][0]['headSha'],
                                   'verificationPassed': True}, at=at)
    return status(root, ref['taskKey'], policy=policy)


def record_review(root, ref, value, *, at=None, policy=None):
    task_dir, attempt, change_value, change_summary, runs = _verified_attempt(root, ref)
    require(attempt['state'] == 'ReadyForReview', 'review_state_not_allowed', attempt['state'])
    normalized = validate_review(value)
    require(change_summary is not None, 'change_evidence_required')
    require(normalized['reviewedHeadSha'] == change_summary['headSha'], 'review_stale')
    effective = _effective_for_head(runs, change_summary['headSha'])
    passed = bool(effective) and all(
        lifecycle.verification_satisfied(
            docs_only(change_value['changedPaths'], policy), value, policy=policy)
        for value, _summary in effective)
    if normalized['verdict'] == 'accepted':
        require(passed, 'verification_not_passed')
    lifecycle.store_evidence(root, ref, 'review', normalized,
                             {'verdict': normalized['verdict'],
                              'reviewer': normalized['reviewer'],
                              'reviewedHeadSha': normalized['reviewedHeadSha']}, at=at)
    target = 'Accepted' if normalized['verdict'] == 'accepted' else 'Rejected'
    lifecycle.transition(root, ref, target, reason='review_' + normalized['verdict'],
                         evidence={'verdict': normalized['verdict'],
                                   'reviewedHeadSha': normalized['reviewedHeadSha'],
                                   'changeSha': change_summary['headSha'],
                                   'verificationPassed': passed}, at=at)
    return status(root, ref['taskKey'], policy=policy)


def record_merge(root, ref, value, *, at=None, policy=None):
    attempt = _attempt(root, ref)
    normalized = validate_merge(value)
    reviewed = normalized.get('reviewedHeadSha')
    if reviewed is not None:
        # The caller may pin the head it believes was reviewed; when it does,
        # it must be the head the accepted review actually covered — a merge
        # receipt for any other head is a mismatch, never a silent accept.
        task_dir = root / 'ledger' / 'tasks' / ref['taskKey']
        entry = attempt['evidence'].get('review')
        summary = _verified(task_dir, entry)[1] if entry else None
        require(summary and summary.get('verdict') == 'accepted'
                and summary.get('reviewedHeadSha') == reviewed,
                'merge_review_head_mismatch')
    # State, prior-outcome and append are judged inside one task lock so an
    # unmerged -> merged progression cannot be raced or silently rewritten.
    lifecycle.store_merge_evidence(root, ref, normalized, at=at)
    return status(root, ref['taskKey'], policy=policy)


def status(root, task_key_value, policy=None):
    report = lifecycle.status(root, task_key_value, policy=policy)
    task_dir = root / 'ledger' / 'tasks' / task_key_value
    for attempt in report['attempts']:
        change = attempt['evidence']['change']
        runs = attempt['evidence']['verification']
        change_value = change_summary = None
        if change:
            change_value, change_summary = _verified(task_dir, change)
        verified_runs = []
        for entry in runs:
            verified_runs.append(_verified(task_dir, entry))
        ok, code = ready_for_review(change_value, verified_runs, policy)
        hint = project_policy.delivery_hint(
            (change_value or {}).get('changedPaths') or [], policy)
        attempt['deliveryHint'] = hint
        attempt['restartScope'] = hint['restartScope']
        if isinstance(attempt.get('completion'), dict):
            attempt['completion']['restartScope'] = hint['restartScope']
        review = attempt['evidence']['review']
        review_summary = _verified(task_dir, review)[1] if review else None
        accepted = bool(ok and review_summary and review_summary.get('verdict') == 'accepted'
                        and review_summary.get('reviewedHeadSha')
                        == (change_summary or {}).get('headSha'))
        attempt['gates'] = {
            'readyForReview': {'ok': ok, 'code': code},
            'accepted': {'ok': accepted,
                         'code': None if accepted else (code or 'review_not_accepted')},
        }
    return report
