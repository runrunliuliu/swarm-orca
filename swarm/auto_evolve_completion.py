"""Deterministic completion evidence for the auto-evolve tick (issue #320).

When a launched attempt's turn ends, the tick — never the agent's own claim —
reads the private archive directory and the worktree's real git state, then
drives the AE-09 gates in :mod:`auto_evolve_evidence`. Only a
``verification.json`` whose records pass ``validate_verification`` (schema,
``passed == (exitCode == 0)``, log read-back SHA256) can reach
``ReadyForReview``; anything missing, stale or contradictory settles ``Failed``
and releases the execution slot and quota reservation.

The archive contract the receiving agent must satisfy is stated in the launch
prompt: ``<archiveDir>/<name>/verification.json`` holds a JSON array (or a
single record, or ``{"verifications": [...]}``) of records with ``command``,
``cwd`` (absolute), ``startedAt``/``finishedAt`` (epoch ms), ``exitCode``,
``passed``, ``headSha`` (``git rev-parse HEAD`` in the worktree), optional
``log`` ``{path, sha256}`` and ``scope``. The change evidence itself is
computed here from git, not trusted from the agent.
"""

import json
import os
import subprocess
from pathlib import Path

import auto_evolve_evidence as evidence
import auto_evolve_lifecycle as lifecycle

VERIFICATION_NAME = 'verification.json'
VERIFICATION_LIMIT = 64
VERIFICATION_FILE_LIMIT = 4 * 1024 * 1024
GIT_TIMEOUT = 30
FILE_DIGEST_LIMIT = 32 * 1024 * 1024
# The host's agentStatus vocabulary (skills/auto-evolve/scripts/launch_delivery.py);
# duplicated because that script directory is not importable from here.
TURN_STATES = frozenset({'working', 'permission'})
TURN_ENDED_STATES = frozenset({'idle', 'done'})


class CompletionError(ValueError):
    """A refused completion observation; ``code`` is the stable refusal name."""

    def __init__(self, code, detail=None):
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
        proc = subprocess.run(['git', '-c', 'core.fsmonitor=', '-C', str(worktree),
                               *args],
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
    base = _git(worktree, 'rev-parse', '--verify', base_ref + '^{commit}').decode().strip()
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
    if not isinstance(records, list) or not all(
            isinstance(record, dict) for record in records):
        raise CompletionError('verification_invalid')
    if not records:
        raise CompletionError('verification_missing')
    if len(records) > VERIFICATION_LIMIT:
        raise CompletionError('verification_invalid')
    return [evidence.validate_verification(record) for record in records]


def assess(worktree, archive_dir, base_ref, *, at, attempt_id, agent):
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
    if change['worktreeCheck'] != 'verified':
        return {**result, 'verdict': 'unknown', 'reason': 'worktree_mismatch',
                'headSha': change['headSha']}
    if not change['changedPaths']:
        return {**result, 'verdict': 'failed', 'reason': 'no_changes',
                'headSha': change['headSha'], 'worktree': change['worktree']}
    try:
        verifications = load_verifications(adir)
    except lifecycle.LifecycleError as error:
        return {**result, 'verdict': 'failed', 'reason': error.code,
                'detail': error.detail, 'headSha': change['headSha']}
    except CompletionError as error:
        return {**result, 'verdict': 'failed', 'reason': error.code,
                'detail': error.detail, 'headSha': change['headSha']}
    if not verifications:
        return {**result, 'verdict': 'failed', 'reason': 'verification_missing',
                'headSha': change['headSha']}
    return {**result, 'verdict': 'ready', 'change': change,
            'verifications': verifications, 'headSha': change['headSha'],
            'changedPathCount': len(change['changedPaths'])}
