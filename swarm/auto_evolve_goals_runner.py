#!/usr/bin/env python3
"""Phase 3 (issue #784): periodic Goals planner runner & manual evaluate spawn.

Wraps ``auto_evolve_goals_planner.draft_and_store_proposal`` with the
operational contract the issue asks for:

- one non-blocking ``flock`` per project state dir (``goals-planner.lock``),
  so a slow read-only Agent never lets a second planner start for the same
  project — from the periodic watcher *or* a manual ``goals-proposal-evaluate``;
- a small run-state file (``goals-evaluate.json``) projected read-only into the
  decision center snapshot as ``goalProposals[].evaluate``
  (``running`` / ``lastRunAt`` / ``lastResult`` / ``lastError``);
- one log file per run under ``goals-planner-logs/`` so a single project's
  failure is isolated and auditable without touching ``auto_evolve_tick.py``.

Stage 1 (the deterministic 0-token trigger) always runs before any Agent
subprocess is spawned; a non-triggering pass never launches ``codex``/``agy``.
This module is a standalone CLI/library and is never imported by
``auto_evolve_tick.py``.
"""

import argparse
import fcntl
import json
import os
import subprocess
import sys
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

sys.dont_write_bytecode = True

import auto_evolve_goals as goals_module
import auto_evolve_goals_planner as goals_planner
from auto_evolve_goals_planner import GoalsPlannerError
from auto_evolve_headless_env import scrub_orca_hook_env
import auto_evolve_lifecycle as lifecycle

LOCK_RELATIVE = Path('goals-planner.lock')
RUN_STATE_RELATIVE = Path('goals-evaluate.json')
LOG_DIR_RELATIVE = Path('goals-planner-logs')

RUN_RESULTS = frozenset({
    'proposed', 'skipped', 'dry_run', 'busy', 'error', 'interrupted',
})
MAX_LAST_ERROR_CHARS = 200
# A manual request writes running=True before the child exists; the lock probe
# alone cannot tell "child still spawning" from "child died". Reconcile only
# after this grace so the projection does not flap during startup.
SPAWN_GRACE_MS = 5000


class GoalsRunnerError(ValueError):
    """A refused goals-runner operation; ``code`` is the stable refusal name."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise GoalsRunnerError(code, detail)


def _fsync_dir(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _write_json_atomic(root, path, payload):
    root = Path(root)
    require(root.is_dir(), 'state_dir_missing', str(root))
    require(not path.is_symlink(), 'runner_store_symlink_refused', str(path))
    temporary = root / ('.%s.%s.%s.tmp' % (path.name, os.getpid(), uuid.uuid4().hex))
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                 0o600)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            stream.write(json.dumps(payload, ensure_ascii=False, indent=2) + '\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    except BaseException:
        try:
            temporary.unlink()
        except OSError:
            pass
        raise
    _fsync_dir(root)


# --------------------------------------------------------------------- lock


def _lock_path(root):
    return Path(root) / LOCK_RELATIVE


def _open_lock(root, *, create=True):
    """Open the per-project lock file; flock is held until the fd closes."""
    root = Path(root)
    require(root.is_dir(), 'state_dir_missing', str(root))
    flags = os.O_RDWR | os.O_NOFOLLOW
    if create:
        flags |= os.O_CREAT
    try:
        fd = os.open(_lock_path(root), flags, 0o600)
    except FileNotFoundError:
        return None
    except OSError as error:
        raise GoalsRunnerError('runner_lock_unavailable',
                               type(error).__name__) from error
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return None
    return fd


def lock_held(root):
    """True while another process holds the per-project planner lock."""
    fd = _open_lock(root, create=False)
    if fd is None:
        # Missing lock file means no holder has ever run; a present-but-locked
        # file already returned None from the flock attempt above only when it
        # existed — disambiguate by checking existence.
        return _lock_path(root).exists()
    os.close(fd)
    return False


@contextmanager
def project_lock(root):
    """Yield the lock fd, or None when another evaluate is in flight."""
    fd = _open_lock(root)
    try:
        yield fd
    finally:
        if fd is not None:
            os.close(fd)


# --------------------------------------------------------------- run state


def run_state_path(root):
    return Path(root) / RUN_STATE_RELATIVE


def _empty_state(repo=None):
    return {
        'schemaVersion': 1,
        'repo': repo,
        'running': False,
        'pid': None,
        'startedAt': None,
        'finishedAt': None,
        'lastRunAt': None,
        'lastFinishedAt': None,
        'lastTrigger': None,
        'lastResult': None,
        'lastError': None,
    }


def _sanitize_error(error, root, *, repo_root=None):
    """Stable, host-path-free error string for the projected run state."""
    def _scrub(text):
        cleaned = text.replace(str(Path(root)), '<state>')
        if repo_root is not None:
            cleaned = cleaned.replace(str(Path(repo_root)), '<repo>')
        return ' '.join(cleaned.split())

    if isinstance(error, (GoalsPlannerError, goals_module.GoalsError,
                          GoalsRunnerError)):
        code = getattr(error, 'code', None) or type(error).__name__
        detail = getattr(error, 'detail', None)
        if isinstance(detail, int) and not isinstance(detail, bool):
            return ('%s: %d' % (code, detail))[:MAX_LAST_ERROR_CHARS]
        return str(code)[:MAX_LAST_ERROR_CHARS]
    name = type(error).__name__
    message = _scrub(str(error))[:120]
    return ('%s: %s' % (name, message))[:MAX_LAST_ERROR_CHARS] if message else name


def _read_run_state_file(root):
    path = run_state_path(root)
    if not path.exists():
        return None
    require(not path.is_symlink(), 'run_state_symlink_refused', str(path))
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError, RecursionError) as error:
        raise GoalsRunnerError('run_state_unreadable',
                               type(error).__name__) from error
    require(isinstance(data, dict), 'run_state_invalid')
    return data


def load_run_state(root, *, reconcile=True, now=None,
                   spawn_grace_ms=SPAWN_GRACE_MS):
    """Read ``goals-evaluate.json``; a stale ``running`` flag is reconciled
    against the lock probe so a killed child cannot wedge the projection.

    A ``running`` record younger than ``spawn_grace_ms`` is left alone: the
    manual trigger claims the state before its child can take the lock, and
    the lock probe alone cannot distinguish "still spawning" from "dead".
    """
    root = Path(root)
    state = _read_run_state_file(root)
    if state is None:
        return _empty_state()
    if state.get('running') and reconcile and not lock_held(root):
        started = state.get('startedAt')
        current = lifecycle.now_ms() if now is None else int(now)
        within_grace = (isinstance(started, (int, float))
                        and not isinstance(started, bool)
                        and current - started < spawn_grace_ms)
        if within_grace:
            return state
        state = {**state, 'running': False,
                 'finishedAt': int(state.get('finishedAt') or state.get('startedAt') or 0),
                 'lastResult': 'interrupted',
                 'lastError': 'evaluate_interrupted'}
        try:
            _write_json_atomic(root, run_state_path(root), state)
        except (OSError, GoalsRunnerError):
            pass
    return state


def project_run_state(root):
    """Read-only center projection: never exposes host paths or pids."""
    try:
        state = load_run_state(Path(root))
    except GoalsRunnerError as error:
        return {'running': False, 'lastRunAt': None, 'lastResult': None,
                'lastError': error.code}
    last_error = state.get('lastError')
    if isinstance(last_error, str):
        # Defense in depth: the file is state-dir data, so re-sanitize on the
        # way out — a hand-edited or older record must never leak host paths.
        last_error = ' '.join(
            last_error.replace(str(Path(root)), '<state>').split()
        )[:MAX_LAST_ERROR_CHARS] or None
    return {
        'running': bool(state.get('running')),
        'lastRunAt': state.get('lastRunAt'),
        'lastFinishedAt': state.get('lastFinishedAt'),
        'lastResult': state.get('lastResult'),
        'lastError': last_error,
        'lastTrigger': state.get('lastTrigger'),
    }


def _write_run_state(root, state):
    _write_json_atomic(root, run_state_path(root), state)


# -------------------------------------------------------------------- logs


def _log_dir(root):
    directory = Path(root) / LOG_DIR_RELATIVE
    directory.mkdir(mode=0o700, exist_ok=True)
    return directory


def _write_run_log(root, *, trigger, result, started_at, finished_at, payload):
    """One bounded log file per evaluate pass; never raises."""
    try:
        directory = _log_dir(root)
        stamp = time.strftime('%Y%m%dT%H%M%SZ', time.gmtime(started_at / 1000))
        path = directory / ('%s-%s-%s.log' % (
            stamp, trigger, uuid.uuid4().hex[:8]))
        body = {
            'trigger': trigger,
            'result': result,
            'startedAt': started_at,
            'finishedAt': finished_at,
            'payload': payload,
        }
        path.write_text(json.dumps(body, ensure_ascii=False, indent=2) + '\n',
                        encoding='utf-8')
    except OSError:
        pass


# -------------------------------------------------------------- evaluate


def evaluate_project(root, *, repo=None, repo_root=None, manual=False,
                     live=False, agent='codex', model=None,
                     reasoning_effort=goals_planner.DEFAULT_REASONING_EFFORT,
                     timeout_seconds=goals_planner.DEFAULT_TIMEOUT_SECONDS,
                     min_unmatched=goals_planner.DEFAULT_UNMATCHED_THRESHOLD,
                     at=None):
    """One guarded planner pass for one project state dir.

    Returns the planner result dict, or ``{'status': 'busy'}`` when another
    evaluate holds the lock. The run-state file is written only by the lock
    holder, so a busy child can never clobber an active run's state.
    """
    root = Path(root)
    require(root.is_dir(), 'state_dir_missing', str(root))
    trigger = 'manual' if manual else 'scheduled'
    started_at = lifecycle.now_ms() if at is None else int(at)

    with project_lock(root) as fd:
        if fd is None:
            return {'status': 'busy', 'trigger': trigger, 'proposal': None}
        try:
            effective_repo = repo or goals_module.stored_repo(root)
        except (goals_module.GoalsError, OSError, ValueError):
            effective_repo = repo
        try:
            state = load_run_state(root, reconcile=False)
        except GoalsRunnerError:
            state = _empty_state()
        state.update({
            'repo': effective_repo or state.get('repo'),
            'running': True,
            'pid': os.getpid(),
            'startedAt': started_at,
            'finishedAt': None,
            'lastRunAt': started_at,
            'lastTrigger': trigger,
            'lastResult': None,
            'lastError': None,
        })
        _write_run_state(root, state)
        try:
            result = goals_planner.draft_and_store_proposal(
                root, repo=repo, repo_root=repo_root, manual=manual,
                live=live, agent=agent, model=model,
                reasoning_effort=reasoning_effort,
                timeout_seconds=timeout_seconds,
                min_unmatched=min_unmatched)
        except Exception as error:  # per-project isolation boundary
            result = {'status': 'error',
                      'error': _sanitize_error(error, root,
                                               repo_root=repo_root),
                      'proposal': None}
        finished_at = lifecycle.now_ms()
        last_result = result.get('status') if isinstance(result, dict) else 'error'
        if last_result not in RUN_RESULTS:
            last_result = 'error'
        last_error = result.get('error') if last_result == 'error' else None
        state.update({
            'running': False,
            'pid': None,
            'finishedAt': finished_at,
            'lastFinishedAt': finished_at,
            'lastResult': last_result,
            'lastError': _sanitize_error_text(last_error) if last_error else None,
        })
        try:
            _write_run_state(root, state)
        except (OSError, GoalsRunnerError):
            pass
        _write_run_log(root, trigger=trigger, result=last_result,
                       started_at=started_at, finished_at=finished_at,
                       payload=result)
        return result


def _sanitize_error_text(value):
    if not isinstance(value, str):
        return None
    text = ' '.join(value.split())
    return text[:MAX_LAST_ERROR_CHARS] or None


# ------------------------------------------------------------- spawn (IPC)


def request_evaluate(root, *, repo, repo_root=None, live=True,
                     agent='codex', model=None,
                     reasoning_effort=goals_planner.DEFAULT_REASONING_EFFORT,
                     timeout_seconds=goals_planner.DEFAULT_TIMEOUT_SECONDS,
                     min_unmatched=goals_planner.DEFAULT_UNMATCHED_THRESHOLD):
    """Non-blocking manual trigger used by the decision-center action.

    Returns ``{'started': bool, ...}`` — never waits for the Agent. A second
    request while a run is active (or the lock is held) is refused as
    ``running`` instead of queueing another planner.
    """
    root = Path(root)
    require(root.is_dir(), 'state_dir_missing', str(root))
    require(isinstance(repo, str) and repo.strip(), 'goals_repo_required')
    state = load_run_state(root)
    if state.get('running') or lock_held(root):
        return {'started': False, 'status': 'running',
                'runState': project_run_state(root)}
    log_path = _log_dir(root) / ('manual-%d-%s.log' % (
        int(time.time() * 1000), uuid.uuid4().hex[:8]))
    argv = [
        sys.executable,
        str(Path(__file__).resolve()),
        'evaluate',
        '--state-dir', str(root),
        '--repo', repo.strip(),
        '--manual',
    ]
    if repo_root:
        argv += ['--repo-root', str(repo_root)]
    if live:
        argv.append('--live')
    argv += ['--agent', agent, '--timeout-seconds', str(int(timeout_seconds))]
    if model:
        argv += ['--model', model]
    argv += ['--reasoning-effort', reasoning_effort,
             '--min-unmatched', str(int(min_unmatched))]
    try:
        log_file = open(log_path, 'ab')
    except OSError as error:
        raise GoalsRunnerError('runner_log_unavailable',
                               type(error).__name__) from error
    # Claim the run state before spawning so the immediate snapshot the center
    # returns already reports running=True and refuses a duplicate click. The
    # child rewrites this record authoritatively once it holds the lock; a
    # spawn failure rolls the claim back.
    prior_state = state
    claimed_at = lifecycle.now_ms()
    claimed = {**state, 'repo': repo.strip() or state.get('repo'),
               'running': True, 'pid': None, 'startedAt': claimed_at,
               'finishedAt': None, 'lastRunAt': claimed_at,
               'lastTrigger': 'manual', 'lastResult': None,
               'lastError': None}
    try:
        _write_run_state(root, claimed)
    except (OSError, GoalsRunnerError):
        pass  # the child still writes the authoritative state once it locks
    try:
        proc = subprocess.Popen(
            argv, stdin=subprocess.DEVNULL, stdout=log_file,
            stderr=subprocess.STDOUT, start_new_session=True,
            env=scrub_orca_hook_env(), close_fds=True)
    except OSError as error:
        log_file.close()
        try:
            _write_run_state(root, prior_state)
        except (OSError, GoalsRunnerError):
            pass
        raise GoalsRunnerError('runner_spawn_failed',
                               type(error).__name__) from error
    # The child owns the log fd from here; Popen duplicated it for the child.
    log_file.close()
    return {'started': True, 'pid': proc.pid, 'log': LOG_DIR_RELATIVE.name}


# ------------------------------------------------------------------ watch


def iter_projects(config, overrides):
    """Merge ``--config`` projects with repeated CLI flags.

    ``overrides['state_dirs']`` / ``overrides['repo_roots']`` are paired by
    index; config entries supply ``stateDir``/``repo``/``repoRoot``.
    """
    projects = []
    seen = set()
    for entry in (config or {}).get('projects') or []:
        state_dir = entry.get('stateDir')
        if isinstance(state_dir, str) and state_dir.strip():
            key = str(Path(state_dir).expanduser())
            if key not in seen:
                seen.add(key)
                projects.append({
                    'stateDir': state_dir.strip(),
                    'repo': entry.get('repo'),
                    'repoRoot': entry.get('repoRoot'),
                })
    state_dirs = overrides.get('state_dirs') or []
    repo_roots = overrides.get('repo_roots') or []
    for index, state_dir in enumerate(state_dirs):
        key = str(Path(state_dir).expanduser())
        if key in seen:
            continue
        seen.add(key)
        repo_root = repo_roots[index] if index < len(repo_roots) else None
        projects.append({'stateDir': state_dir, 'repo': None,
                         'repoRoot': repo_root})
    return projects


def watch_once(projects, *, live=False, agent='codex', model=None,
               reasoning_effort=goals_planner.DEFAULT_REASONING_EFFORT,
               timeout_seconds=goals_planner.DEFAULT_TIMEOUT_SECONDS,
               min_unmatched=goals_planner.DEFAULT_UNMATCHED_THRESHOLD,
               at=None):
    """One pass over every registered project; failures stay per-project."""
    outcomes = []
    for project in projects:
        root = project['stateDir']
        try:
            result = evaluate_project(
                root, repo=project.get('repo'),
                repo_root=project.get('repoRoot'), manual=False, live=live,
                agent=agent, model=model,
                reasoning_effort=reasoning_effort,
                timeout_seconds=timeout_seconds,
                min_unmatched=min_unmatched, at=at)
            outcomes.append({'stateDir': str(root),
                             'status': result.get('status')})
        except Exception as error:
            # evaluate_project already isolates planner errors; this boundary
            # covers lock/state IO so one bad project never stops the pass.
            outcomes.append({'stateDir': str(root), 'status': 'error',
                             'error': type(error).__name__})
            try:
                _write_run_log(root, trigger='scheduled', result='error',
                               started_at=lifecycle.now_ms(),
                               finished_at=lifecycle.now_ms(),
                               payload={'error': type(error).__name__})
            except Exception:
                pass
    return outcomes


def watch(projects, *, interval_seconds, live=False, agent='codex',
          model=None, reasoning_effort=goals_planner.DEFAULT_REASONING_EFFORT,
          timeout_seconds=goals_planner.DEFAULT_TIMEOUT_SECONDS,
          min_unmatched=goals_planner.DEFAULT_UNMATCHED_THRESHOLD,
          once=False, sleep=time.sleep, clock=time.monotonic):
    """Periodic pass loop; ``interval_seconds`` is measured between pass starts."""
    require(interval_seconds >= 0, 'watch_interval_invalid', interval_seconds)
    while True:
        started = clock()
        outcomes = watch_once(
            projects, live=live, agent=agent, model=model,
            reasoning_effort=reasoning_effort,
            timeout_seconds=timeout_seconds, min_unmatched=min_unmatched)
        print(json.dumps({'pass': {'outcomes': outcomes}}, ensure_ascii=False))
        if once:
            return outcomes
        elapsed = clock() - started
        remaining = max(0.0, interval_seconds - elapsed)
        if remaining:
            sleep(remaining)


def load_watch_config(path):
    """Optional JSON config: interval/agent defaults + per-project roots."""
    require(isinstance(path, str) and path, 'watch_config_required')
    config_path = Path(path)
    require(config_path.is_file() and not config_path.is_symlink(),
            'watch_config_invalid', str(config_path))
    try:
        data = json.loads(config_path.read_text(encoding='utf-8'))
    except (OSError, ValueError, RecursionError) as error:
        raise GoalsRunnerError('watch_config_unreadable',
                               type(error).__name__) from error
    require(isinstance(data, dict), 'watch_config_invalid')
    return data


# -------------------------------------------------------------------- CLI


def build_parser():
    parser = argparse.ArgumentParser(
        description='Goals planner periodic runner & manual evaluate (issue #784).')
    sub = parser.add_subparsers(dest='command', required=True)

    def _planner_args(p):
        p.add_argument('--repo', default=None)
        p.add_argument('--min-unmatched', type=int,
                       default=goals_planner.DEFAULT_UNMATCHED_THRESHOLD)
        p.add_argument('--live', action='store_true',
                       help='invoke the read-only Planner agent (costs tokens)')
        p.add_argument('--agent', default=None,
                       choices=('codex', 'agy', 'antigravity'))
        p.add_argument('--model', default=None)
        p.add_argument('--reasoning-effort',
                       default=goals_planner.DEFAULT_REASONING_EFFORT)
        p.add_argument('--timeout-seconds', type=int,
                       default=goals_planner.DEFAULT_TIMEOUT_SECONDS)

    watch_cmd = sub.add_parser('watch', help='periodic multi-project pass')
    watch_cmd.add_argument('--state-dir', action='append', default=[])
    watch_cmd.add_argument('--repo-root', action='append', default=[],
                           help='paired by index with --state-dir')
    watch_cmd.add_argument('--config', default=None,
                           help='JSON file: intervalSeconds/agent/projects[]')
    watch_cmd.add_argument('--interval-seconds', type=float, default=None)
    watch_cmd.add_argument('--once', action='store_true')
    _planner_args(watch_cmd)

    evaluate_cmd = sub.add_parser(
        'evaluate', help='one guarded planner pass (manual or scheduled)')
    evaluate_cmd.add_argument('--state-dir', required=True)
    evaluate_cmd.add_argument('--repo-root', default=None)
    _planner_args(evaluate_cmd)
    evaluate_cmd.add_argument('--manual', action='store_true')

    state_cmd = sub.add_parser('state', help='print the run-state projection')
    state_cmd.add_argument('--state-dir', required=True)

    return parser


def _watch_options(args, config):
    """CLI-over-config precedence for the planner knobs ``watch`` consumes.

    ``--agent`` defaults to None so an explicit config ``agent`` is honored;
    numeric/string knobs fall back to the planner defaults when neither side
    sets them.
    """
    return {
        'live': args.live or bool(config.get('live')),
        'agent': args.agent or config.get('agent') or 'codex',
        'model': args.model if args.model is not None else config.get('model'),
        'reasoning_effort': (
            args.reasoning_effort
            if args.reasoning_effort != goals_planner.DEFAULT_REASONING_EFFORT
            else (config.get('reasoningEffort')
                  or goals_planner.DEFAULT_REASONING_EFFORT)),
        'timeout_seconds': (
            args.timeout_seconds
            if args.timeout_seconds != goals_planner.DEFAULT_TIMEOUT_SECONDS
            else int(config.get('timeoutSeconds')
                     or goals_planner.DEFAULT_TIMEOUT_SECONDS)),
        'min_unmatched': (
            args.min_unmatched
            if args.min_unmatched != goals_planner.DEFAULT_UNMATCHED_THRESHOLD
            else int(config.get('minUnmatched')
                     or goals_planner.DEFAULT_UNMATCHED_THRESHOLD)),
    }


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        if args.command == 'state':
            print(json.dumps(project_run_state(args.state_dir),
                             ensure_ascii=False))
            return 0
        if args.command == 'evaluate':
            result = evaluate_project(
                args.state_dir, repo=args.repo, repo_root=args.repo_root,
                manual=args.manual, live=args.live,
                agent=args.agent or 'codex',
                model=args.model, reasoning_effort=args.reasoning_effort,
                timeout_seconds=args.timeout_seconds,
                min_unmatched=args.min_unmatched)
            print(json.dumps(result, ensure_ascii=False))
            return 0
        # watch
        config = load_watch_config(args.config) if args.config else {}
        cfg_interval = config.get('intervalSeconds')
        interval = (args.interval_seconds if args.interval_seconds is not None
                    else (float(cfg_interval) if cfg_interval is not None else 900.0))
        options = _watch_options(args, config)
        projects = iter_projects(config, {
            'state_dirs': args.state_dir,
            'repo_roots': args.repo_root,
        })
        require(projects, 'watch_projects_empty')
        watch(projects, interval_seconds=interval, once=args.once, **options)
        return 0
    except (GoalsRunnerError, GoalsPlannerError, goals_module.GoalsError) as error:
        print(json.dumps({'ok': False, 'error': getattr(error, 'code', None)
                          or type(error).__name__,
                          'detail': getattr(error, 'detail', None)},
                         ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
