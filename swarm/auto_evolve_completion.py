"""Deterministic completion evidence for the auto-evolve tick (issue #320).

When a launched attempt's turn ends, the tick — never the agent's own claim —
reads the private archive directory and the worktree's real git state, then
drives the AE-09 gates in :mod:`auto_evolve_evidence`. Only a
``verification.json`` whose records pass ``validate_verification`` (schema,
``passed == (exitCode == 0)``, log read-back SHA256) can reach
``ReadyForReview``; a change whose paths are all documentation may instead
rely on a ``not-applicable`` record or an empty ``run_blast.sh`` selection.
Pass/fail is judged per latest record for each ``(headSha, cwd, command)``,
so a rerun supersedes only its own earlier records. Anything missing, stale
or contradictory settles ``Failed`` and releases the execution slot and
quota reservation.

The archive contract the receiving agent must satisfy is stated in the launch
prompt: ``<archiveDir>/<name>/verification.json`` holds a JSON array (or a
single record, or ``{"verifications": [...]}``) of records with ``command``,
``cwd`` (absolute), ``startedAt``/``finishedAt`` (epoch ms), ``exitCode``,
``passed``, ``headSha`` (``git rev-parse HEAD`` in the worktree), optional
``log`` ``{path, sha256}`` and ``scope``. The change evidence itself is
computed here from git, not trusted from the agent.
"""

import json
import math
import os
import subprocess
from pathlib import Path

import auto_evolve_evidence as evidence
import auto_evolve_lifecycle as lifecycle
import auto_evolve_project_policy as project_policy

VERIFICATION_NAME = 'verification.json'
VERIFICATION_LIMIT = 64
VERIFICATION_FILE_LIMIT = 4 * 1024 * 1024
GIT_TIMEOUT = 30
FILE_DIGEST_LIMIT = 32 * 1024 * 1024
# The host's agentStatus vocabulary (skills/auto-evolve/scripts/launch_delivery.py);
# duplicated because that script directory is not importable from here.
TURN_STATES = frozenset({'working', 'permission'})
TURN_ENDED_STATES = frozenset({'idle', 'done'})
# Raw hook states on a `terminal.agentTurnEvidence` row. `blocked`/`waiting` are
# the hook vocabulary for a turn parked on a human, never a finished one.
EVIDENCE_LIVE_STATES = frozenset({'working', 'blocked', 'waiting'})
EVIDENCE_STATES = EVIDENCE_LIVE_STATES | {'done'}


def _evidence_number(value):
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and math.isfinite(value))


def _evidence_session(evidence):
    session = evidence.get('providerSession')
    if not isinstance(session, dict) or not session.get('id'):
        return None
    return {'key': session.get('key'), 'id': session.get('id')}


def _evidence_row(evidence, *, agent, worktree_id, handle):
    """The binding checks shared by baseline capture and end verification.

    Returns ``{'reason': <hold>}`` or the normalized row fields. Nothing here
    trusts the row's state — a `done` row and a `working` row pass the same
    identity and timestamp-chain gates.
    """
    if not isinstance(evidence, dict):
        return {'reason': 'no_hook_record'}
    if evidence.get('connectionId') is not None:
        return {'reason': 'remote_row'}
    if evidence.get('providerSessionOnly') is True \
            or evidence.get('restoredUnconfirmed') is True:
        return {'reason': 'unusable_row'}
    row_agent = evidence.get('agentType')
    if not isinstance(row_agent, str) or not row_agent:
        return {'reason': 'agent_unverifiable'}
    if agent and row_agent != agent:
        return {'reason': 'agent_mismatch'}
    row_worktree = evidence.get('worktreeId')
    if not worktree_id or not isinstance(row_worktree, str) or not row_worktree:
        return {'reason': 'worktree_unbound'}
    if row_worktree != worktree_id:
        return {'reason': 'worktree_mismatch'}
    row_handle = evidence.get('terminalHandle')
    if row_handle is not None and row_handle != handle:
        return {'reason': 'terminal_mismatch'}
    state = evidence.get('state')
    if state not in EVIDENCE_STATES:
        return {'reason': 'unusable_row'}
    state_started = evidence.get('stateStartedAt')
    received = evidence.get('receivedAt')
    turn_started = evidence.get('turnStartedAt')
    if not (_evidence_number(state_started) and _evidence_number(received)) \
            or received < state_started:
        return {'reason': 'chain_incomplete'}
    # `stateStartedAt` pins the whole working run while `turnStartedAt` tracks
    # the current turn, so the turn clock may postdate the state clock; it can
    # never postdate the row's own receipt.
    if turn_started is not None and (not _evidence_number(turn_started)
                                     or turn_started > received):
        return {'reason': 'chain_incomplete'}
    return {'agentType': row_agent, 'worktreeId': row_worktree,
            'terminalHandle': row_handle, 'paneKey': evidence.get('paneKey'),
            'state': state, 'stateStartedAt': state_started,
            'receivedAt': received, 'turnStartedAt': turn_started,
            'executionId': evidence.get('executionId'),
            'providerSession': _evidence_session(evidence),
            'sessionBoundary': evidence.get('sessionBoundary') is True,
            'interrupted': evidence.get('interrupted') is True}


def first_turn_baseline(evidence, *, agent, worktree_id, handle, at):
    """The launch-time first-turn binding, or None when the row cannot prove it.

    Called once inside the launch window: the terminal was just created for
    this attempt, so any usable row on it is provably the launch's first turn
    regardless of its state — a fast finisher's `done` binds exactly like a
    still-running `working` row. A missing turn clock or a failed binding
    check yields no baseline; the attempt then only ever holds, never settles
    on unverifiable evidence.
    """
    row = _evidence_row(evidence, agent=agent, worktree_id=worktree_id, handle=handle)
    if 'reason' in row or not _evidence_number(row['turnStartedAt']):
        return None
    return {'turnStartedAt': row['turnStartedAt'],
            'providerSession': row['providerSession'],
            'executionId': row['executionId'],
            'agentType': row['agentType'],
            'paneKey': row['paneKey'],
            'worktreeId': row['worktreeId'],
            'terminalHandle': row['terminalHandle'],
            'capturedAt': at}


def turn_end_evidence(evidence, *, agent, worktree_id, handle, baseline, at):
    """Verified historical turn-end verdict for a stale live status (issue #433).

    ``evidence`` is the host's newest hook row for the terminal, read through
    ``terminal.agentTurnEvidence`` with no freshness gate. It only counts as this
    attempt's turn end when every binding holds: local row, matching agent /
    worktree / terminal, a complete timestamp chain, and — for `done` — the same
    ``turnStartedAt`` (plus provider session and process incarnation when the
    baseline recorded them) as the attempt's launch-time turn binding.
    Anything missing or contradictory is a hold reason, never a settlement.

    This verdict never yields a baseline: the binding is captured once at
    launch by ``first_turn_baseline`` while the terminal is provably new, so a
    later turn observed during reconcile can never back-fill it (#433).
    """
    verdict = {'ended': False, 'reason': None}
    row = _evidence_row(evidence, agent=agent, worktree_id=worktree_id, handle=handle)
    if 'reason' in row:
        return {**verdict, 'reason': row['reason']}
    state = row['state']
    turn_started = row['turnStartedAt']
    known = baseline if isinstance(baseline, dict) else {}
    baseline_turn = known.get('turnStartedAt')
    if state in EVIDENCE_LIVE_STATES:
        if not _evidence_number(turn_started):
            return {**verdict, 'reason': 'turn_clock_missing'}
        if _evidence_number(baseline_turn) and turn_started != baseline_turn:
            return {**verdict, 'reason': 'newer_turn'}
        return {**verdict,
                'reason': 'turn_running' if state == 'working' else 'permission_wait'}
    if row['sessionBoundary']:
        return {**verdict, 'reason': 'session_boundary'}
    if not _evidence_number(turn_started) or not _evidence_number(baseline_turn):
        return {**verdict, 'reason': 'turn_unbound'}
    if turn_started != baseline_turn:
        return {**verdict, 'reason': 'turn_mismatch'}
    base_session = known.get('providerSession')
    if agent == 'trae' and not (isinstance(base_session, dict) and base_session.get('id')):
        return {**verdict, 'reason': 'session_unbound'}
    if isinstance(base_session, dict) and base_session.get('id'):
        session = row['providerSession']
        if not (session and session.get('key') == base_session.get('key')
                and session.get('id') == base_session.get('id')):
            return {**verdict, 'reason': 'session_mismatch'}
    base_execution = known.get('executionId')
    if isinstance(base_execution, str) and base_execution \
            and row['executionId'] != base_execution:
        return {**verdict, 'reason': 'process_mismatch'}
    return {'ended': True, 'reason': None, 'endedAt': row['stateStartedAt'],
            'turnStartedAt': turn_started,
            'interrupted': row['interrupted']}


class CompletionError(ValueError):
    """A refused completion observation; ``code`` is the stable refusal name."""

    def __init__(self, code, detail=None, *, offending=None):
        self.offending = offending
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def turn_ended(agent_status):
    """The launched turn is over: agent idle/done, or no agent process left.

    ``permission`` is a turn blocked on a human, not a finished one; an agent
    still publishing ``working`` is still executing. A missing status surface
    only counts as ended when the host explicitly reports no agent running.
    """
    if not isinstance(agent_status, dict):
        return False
    if agent_status.get('isRunningAgent') is False:
        return True
    status = agent_status.get('status')
    if status in TURN_STATES:
        return False
    if agent_status.get('isRunningAgent') is True:
        return status in TURN_ENDED_STATES
    return status in TURN_ENDED_STATES


def _git(worktree, *args):
    try:
        proc = subprocess.run(['git', '--no-optional-locks', '-c', 'core.fsmonitor=',
                               '-C', str(worktree), *args],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              timeout=GIT_TIMEOUT)
    except (OSError, subprocess.SubprocessError) as error:
        raise CompletionError('git_unavailable', type(error).__name__)
    if proc.returncode != 0:
        detail = (proc.stderr or b'').decode('utf-8', 'replace').strip()
        raise CompletionError('git_failed', detail[:300] or 'exit %d' % proc.returncode)
    return proc.stdout


def _relative(value):
    if (not isinstance(value, str) or not value or Path(value).is_absolute()
            or any(part in ('.', '..', '') for part in value.split('/'))):
        raise CompletionError('change_path_invalid', value)
    return value


def _file_digest(path):
    try:
        if not path.is_file() or path.is_symlink():
            return None
        if path.stat().st_size > FILE_DIGEST_LIMIT:
            return None
        return lifecycle.digest(path.read_bytes())
    except OSError:
        return None


def observe_change(worktree, base_ref, *, at, attempt_id, agent):
    """The change evidence built from the worktree's real git state.

    ``changedPaths`` is every tracked difference against the resolved base
    plus untracked files, so committed and uncommitted work are both covered.
    ``risk`` stays ``low``: the pilot authorization only admits independently
    verifiable low-risk issues, and the human review gate still applies.
    """
    top = _git(worktree, 'rev-parse', '--show-toplevel').decode().strip()
    check = ('verified' if os.path.realpath(top) == os.path.realpath(worktree)
             else 'mismatch')
    head = _git(worktree, 'rev-parse', 'HEAD').decode().strip()
    base = _git(worktree, 'rev-parse', '--verify', '--end-of-options',
                base_ref + '^{commit}').decode().strip()
    tracked = _git(worktree, 'diff', '--name-only', '-z', base).decode().split('\0')
    untracked = _git(worktree, 'ls-files', '--others', '--exclude-standard', '-z') \
        .decode().split('\0')
    changed = []
    for path in sorted({item for item in tracked + untracked if item}):
        _relative(path)
        entry = {'path': path}
        digest = _file_digest(Path(worktree) / path)
        if digest is not None:
            entry['sha256'] = digest
        changed.append(entry)
    return {'worktree': str(worktree), 'baseSha': base, 'headSha': head,
            'changedPaths': changed, 'producedAt': at,
            'producer': {'attemptId': attempt_id, 'agent': agent},
            'worktreeCheck': check, 'risk': 'low'}


def load_verifications(archive_dir):
    """Read and validate every archived verification record (read-only)."""
    path = Path(archive_dir) / VERIFICATION_NAME
    if not path.is_file():
        raise CompletionError('verification_missing', str(path))
    try:
        if path.stat().st_size > VERIFICATION_FILE_LIMIT:
            raise CompletionError('verification_invalid')
        raw = json.loads(path.read_bytes())
    except CompletionError:
        raise
    except (OSError, ValueError) as error:
        raise CompletionError('verification_invalid', type(error).__name__)
    if isinstance(raw, dict):
        records = raw.get('verifications')
        records = raw if records is None else records
        if isinstance(records, dict):
            records = [records]
    elif isinstance(raw, list):
        records = raw
    else:
        records = None
    if not isinstance(records, list):
        raise CompletionError('verification_invalid')
    if not records:
        raise CompletionError('verification_missing')
    if len(records) > VERIFICATION_LIMIT:
        raise CompletionError('verification_invalid')
    validated = []
    for index, record in enumerate(records):
        if not isinstance(record, dict):
            raise CompletionError('verification_invalid', offending={'index': index})
        try:
            validated.append(evidence.validate_verification(record))
        except lifecycle.LifecycleError as error:
            entry = {'index': index}
            if isinstance(record.get('command'), str):
                entry['command'] = record['command']
            raise CompletionError(error.code, error.detail, offending=entry) from error
    return validated


def assess(worktree, archive_dir, base_ref, *, at, attempt_id, agent, policy=None):
    """One read-only completion assessment; never writes to either store.

    ``ready`` carries the change and normalized verification materials for the
    caller to record; ``failed`` is a deterministic evidence verdict;
    ``unknown``/``unavailable`` means observation itself failed and the attempt
    must stay put for a later round or a human.
    """
    result = {'at': at, 'archiveDir': str(archive_dir) if archive_dir else None}
    if not worktree or not archive_dir or not base_ref:
        return {**result, 'verdict': 'unavailable', 'reason': 'settle_context_missing'}
    wt = Path(worktree)
    if not wt.is_absolute() or not wt.is_dir():
        return {**result, 'verdict': 'unknown', 'reason': 'worktree_unavailable'}
    adir = Path(archive_dir)
    if not adir.is_absolute() or not adir.is_dir():
        return {**result, 'verdict': 'failed', 'reason': 'archive_missing'}
    try:
        change = observe_change(wt, base_ref, at=at,
                                attempt_id=attempt_id, agent=agent)
    except CompletionError as error:
        return {**result, 'verdict': 'unknown', 'reason': error.code,
                'detail': error.detail}
    hint = project_policy.delivery_hint(change['changedPaths'], policy)
    result = {**result, 'headSha': change['headSha'], 'restartScope': hint['restartScope'],
              'deliveryHint': hint}
    if change['worktreeCheck'] != 'verified':
        return {**result, 'verdict': 'unknown', 'reason': 'worktree_mismatch'}
    if not change['changedPaths']:
        return {**result, 'verdict': 'failed', 'reason': 'no_changes',
                'worktree': change['worktree']}
    try:
        verifications = load_verifications(adir)
    except CompletionError as error:
        return {**result, 'verdict': 'failed', 'reason': error.code,
                'detail': error.detail,
                'offending': [error.offending] if error.offending else []}
    if not verifications:
        return {**result, 'verdict': 'failed', 'reason': 'verification_missing'}
    return {**result, 'verdict': 'ready', 'change': change,
            'verifications': verifications,
            'changedPathCount': len(change['changedPaths'])}
