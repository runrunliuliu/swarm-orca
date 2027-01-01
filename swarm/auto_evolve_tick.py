#!/usr/bin/env python3
"""Collect one live Auto Evolve snapshot. Only --execute may refill a slot."""
import argparse
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid
from argparse import Namespace
from pathlib import Path

sys.dont_write_bytecode = True

from auto_evolve_tick_rpc import (TURN_EVIDENCE_CAPABILITY, RpcError, blocking_stops, call,
                                  complete, launch_mode, plan, rpc, task_tier)
from auto_evolve_prompts import (
    ISSUE_BRIEF_BODY_LIMIT, ISSUE_BRIEF_COMMENT_BODY_LIMIT, ISSUE_BRIEF_COMMENT_LIMIT,
    ISSUE_BRIEF_NAME, MENTORED_BOOTSTRAP_PROMPT, MENTOR_MODE_CHECKPOINT_PATH,
    MENTOR_MODE_SKILL_PATH, issue_brief_text, materialize_issue_brief, task_prompt,
)
from auto_evolve_mentor import PROMPT_DELIVERY_CAPABILITY, mentor_watch_config
import auto_evolve_launch as launching
import auto_evolve_reconcile as reconciliation
import auto_evolve_settlement as settlement
import auto_evolve_delivery_queue as delivery_queue
import auto_evolve_delivery_launch as delivery_launch
import auto_evolve_delivery_closeout as delivery_closeout
import auto_evolve_merge_train as merge_train_sync
import auto_evolve_evidence as evidence
import auto_evolve_goals as goals_module
import auto_evolve_issue_source as issue_source
import auto_evolve_lifecycle as ledger
import auto_evolve_live_config as live_config
import auto_evolve_ops as ops
import auto_evolve_project_policy as project_policy
import auto_evolve_scheduler as scheduler
import auto_evolve_taskflow as taskflow

CAPABILITIES = {'worktree.create-idempotency.v1', 'task-source-context.v1',
                'worktree.linked-work-item-context.v1'}
BASE_GIT_TIMEOUT = 30

# Issue #555: per-tick cap on judge-hint ``task-tier:*`` label writes, so one
# round can never fan out into unbounded GitHub writes.
TASK_TIER_LABEL_BACKFILL_LIMIT = 10


def launch_agents(config):
    """Return the normalized (allowedAgents, startupAgent) pair, or refuse.

    `allowedAgents` is the Quota Routing whitelist; `startupAgent` stays the
    single-agent form. A missing key, a present-but-invalid value and a
    `startupAgent` outside the whitelist are distinct refusals, never a silent
    fallback to a default agent.
    """
    if 'allowedAgents' not in config and 'startupAgent' not in config:
        rpc.require(False, 'agent_authorization_required')
    allowed = config.get('allowedAgents')
    if 'allowedAgents' in config:
        rpc.require(isinstance(allowed, list) and allowed, 'invalid_allowed_agents')
        rpc.require(all(isinstance(agent, str) and agent.strip()
                        and agent.strip() != '*' for agent in allowed),
                    'invalid_allowed_agents')
        allowed = tuple(dict.fromkeys(allowed))
    startup = config.get('startupAgent')
    if 'startupAgent' in config:
        rpc.require(isinstance(startup, str) and startup.strip(), 'invalid_startup_agent')
    if allowed is not None and startup is not None:
        rpc.require(startup in allowed, 'startup_agent_not_allowed')
    return allowed, startup


def baseline_git(path, code, *args):
    try:
        return subprocess.run(
            ['git', *args], cwd=path,
            env={**os.environ, 'GIT_TERMINAL_PROMPT': '0'},
            capture_output=True, text=True, errors='replace', check=True,
            timeout=BASE_GIT_TIMEOUT).stdout.strip()
    except subprocess.CalledProcessError as error:
        # Git stderr may include remote URLs containing credentials.
        raise scheduler.SchedulerError(code, f'git exit {error.returncode}') from error
    except (OSError, subprocess.TimeoutExpired) as error:
        raise scheduler.SchedulerError(code, type(error).__name__) from error


def resolve_baseline(config, repo, clock):
    if 'baseBranch' in config:
        scheduler.require('baseRef' not in config, 'base_config_conflict')
        return {'sha': config['baseBranch'], 'source': 'pinned_base'}

    ref = config.get('baseRef', 'origin/main')
    scheduler.require(isinstance(ref, str), 'base_ref_invalid')
    remote, sep, branch = ref.partition('/')
    scheduler.require(sep and branch and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*', remote)
                      and '\x00' not in branch, 'base_ref_invalid')
    path = repo.get('path')
    scheduler.require(isinstance(path, str) and Path(path).is_absolute()
                      and (Path(path) / '.git').exists(), 'base_repo_path_invalid')
    source = f'refs/heads/{branch}'
    baseline_git(path, 'base_ref_invalid', 'check-ref-format', source)
    baseline_git(path, 'base_remote_unavailable', 'remote', 'get-url', remote)

    # Resolve only what this fetch returned, even if another process fetches or
    # changes the tracking ref at the same time.
    fetched = f'refs/auto-evolve/baselines/{uuid.uuid4().hex}'
    try:
        baseline_git(path, 'base_fetch_failed', 'fetch', '--no-tags', '--no-prune',
                     '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=',
                     '--', remote, f'{source}:{fetched}')
        sha = baseline_git(path, 'base_resolution_failed', 'rev-parse', '--verify',
                           f'{fetched}^{{commit}}')
        scheduler.require(re.fullmatch(r'[0-9a-f]{40}', sha), 'base_resolution_failed')
        resolved_at = clock()
    except scheduler.SchedulerError as error:
        try:
            baseline_git(path, 'base_ref_cleanup_failed', 'update-ref', '-d', fetched)
        except scheduler.SchedulerError as cleanup:
            raise scheduler.SchedulerError(error.code, f'{error.detail}, {cleanup}') from error
        raise
    baseline_git(path, 'base_ref_cleanup_failed', 'update-ref', '-d', fetched)
    return {'sha': sha, 'source': 'remote_ref', 'ref': ref, 'resolvedAt': resolved_at}


def create_params(request, auth, config):
    number = request['issue']
    repo = request['repo'][3:]
    decision = launch_mode.decide_launch_mode(
        config.get('facts', {}).get(str(number), {}), {'allows_swarm': False})
    rpc.require(decision['mode'] == 'single', 'single_only')
    allowed, startup = launch_agents(config)
    if allowed is not None:
        rpc.require(request['agent'] in allowed, 'agent_not_authorized')
    else:
        rpc.require(startup == request['agent'], 'agent_not_authorized')
    mentored = request.get('launchMode') == 'mentored'
    if mentored:
        # The Mentor is a second agent launch: it must clear the same
        # whitelist (or the single-agent pin) as the Worker (issue #526).
        mentor_agent = (request.get('mentor') or {}).get('agent')
        rpc.require(isinstance(mentor_agent, str) and mentor_agent.strip()
                    and (allowed is not None and mentor_agent in allowed
                         or allowed is None and mentor_agent == startup),
                    'agent_not_authorized')
    work, archive = (Path(config[key]) for key in ('workDir', 'archiveDir'))
    rpc.require(work.is_absolute() and archive.is_absolute()
                and work.resolve() != archive.resolve(), 'distinct_absolute_directories_required')
    # Issue #752: the Orca #721 providerIdentity.provider ('github' or 'gitea')
    # is stamped on both the task-source context and the linked work item so
    # the created workspace's identity matches the issue backend it came from.
    provider = ((request.get('providerIdentity') or {}).get('provider')
                or 'github')
    rpc.require(provider in ('github', 'gitea'), 'provider_identity_required')
    context = {'kind': 'task-source', 'provider': provider, 'hostId': 'local',
               'repoId': repo, 'projectId': config['projectId'],
               'providerIdentity': request['providerIdentity']}
    if config.get('projectHostSetupId'):
        context['projectHostSetupId'] = config['projectHostSetupId']
    name = 'issue-%d-%s' % (number, request['attemptId'][:12])
    prompt = (MENTORED_BOOTSTRAP_PROMPT if mentored
              else task_prompt(request, auth, config, name))
    params = {'repo': request['repo'], 'name': name, 'baseBranch': config['baseBranch'],
              'linkedIssue': number, 'linkedTaskSourceContext': context,
              'linkedWorkItem': {'provider': provider, 'type': 'issue', 'repoId': repo,
                                 'number': number, 'title': request['title'], 'url': request['url']},
              'startupAgent': request['agent'], 'startupPrompt': prompt,
              'noParent': True, 'setupDecision': 'skip', 'activate': False,
              'clientMutationId': request['attemptId']}
    if 'autoEvolveCandidate' in request:
        params['autoEvolveCandidate'] = request['autoEvolveCandidate']
    rpc.validate('worktree.create', params)
    return params


def task_tier_decision(issue_record, config):
    """Resolve the dispatch tier for one frozen issue (issue #260).

    A unique ``task-tier:<tier>`` label is authoritative. The private launch
    config may carry ``taskTierVerdicts`` — ``{"<issue>": <classifier verdict>}``
    with optional ``inputDigest``/``scope``/``scopeChanged`` — produced offline
    by the shared classification prompt for issues whose label is missing,
    conflicting, or whose dispatch scope explicitly changed. A verdict whose
    recorded digest no longer matches the frozen issue is stale and ignored:
    the dispatch then falls back to ``standard`` with the reason recorded —
    unless the issue's own label already decided, which a stale verdict can
    never override. When neither label nor verdict yields a tier, the
    ``goals.judge`` ``taskTier`` annotation cached on the snapshot issue is
    the next source (issue #528), recorded as ``source: 'judge'``.
    """
    return task_tier.resolve_dispatch(issue_record, task_tier.verdicts_entry(config, issue_record))


def goal_judge_config(args):
    """live.goals.judge from an explicit host config (or the host env path).

    Absent configuration returns None so collect_snapshot makes zero model
    calls and stays on the pre-judge baseline.
    """
    path = getattr(args, 'host_config', None)
    if not path:
        root = os.environ.get('ORCA_USER_DATA_PATH')
        if isinstance(root, str) and Path(root).is_absolute():
            candidate = Path(root) / 'auto-evolve-host.json'
            if candidate.is_file():
                path = str(candidate)
    if not path:
        return None
    try:
        document = json.loads(Path(path).read_text())
        live = live_config.normalize_live(
            document.get('live') if isinstance(document, dict) else None)
    except (OSError, ValueError, TypeError, live_config.LiveConfigError):
        return None
    judge = (live.get('goals') or {}).get('judge')
    return dict(judge) if isinstance(judge, dict) else None


def project_policy_config(args):
    """Read the project's verification/delivery policy.

    Precedence: launch file `projectPolicy` -> `<stateDir>/project-policy.json`
    -> host config `projectPolicy` -> backward-compatible defaults.
    """
    launch_path = getattr(args, 'launch_file', None)
    if launch_path and Path(launch_path).is_file():
        try:
            doc = json.loads(Path(launch_path).read_text())
        except (OSError, ValueError) as error:
            raise project_policy.ProjectPolicyError(
                'project_policy_unreadable', type(error).__name__) from error
        if isinstance(doc, dict) and 'projectPolicy' in doc:
            return project_policy.from_document(doc)
    state_dir = getattr(args, 'state_dir', None)
    if state_dir and project_policy.state_policy_path(state_dir).is_file():
        return project_policy.load_file(project_policy.state_policy_path(state_dir))
    host_path = getattr(args, 'host_config', None)
    if not host_path:
        root = os.environ.get('ORCA_USER_DATA_PATH')
        if isinstance(root, str) and Path(root).is_absolute():
            candidate = Path(root) / 'auto-evolve-host.json'
            if candidate.is_file():
                host_path = str(candidate)
    return project_policy.for_host(state_dir, host_path) or project_policy.default_policy()


def _write_text_atomic(path, text):
    """Replace one text file durably; the parent directory is fsynced too."""
    path = Path(path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix='.' + path.name + '.', suffix='.tmp',
                                    dir=str(path.parent))
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, path)
        dir_fd = os.open(str(path.parent), os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _delivery_report_text(task_key, state):
    """The deterministic delivery report archived when no worker report exists."""
    request = state.get('request') or {}
    resolved = state.get('resolved') or {}
    detail = state.get('detail') if isinstance(state.get('detail'), dict) else {}
    launch = detail.get('launch') if isinstance(detail.get('launch'), dict) else {}
    existing_pr = launch.get('existingPullRequest') \
        if isinstance(launch.get('existingPullRequest'), dict) else {}
    target = request.get('target') if isinstance(request.get('target'), dict) else {}
    lines = [
        '# Auto Evolve delivery report', '',
        f"- taskKey: `{task_key}`",
        f"- attemptId: `{request.get('attemptId')}`",
        f"- requestKey: `{state.get('requestKey')}`",
        f"- reviewedHead: `{request.get('reviewedHead')}`",
        f"- target: `{target.get('remote')}` / `{target.get('branch')}`",
        f"- integration: `{request.get('integration')}`",
        f"- policyRevision: `{request.get('policyRevision') or 'unknown'}`",
        '', '## Proven merge fact',
        f"- merged: `{resolved.get('state') == 'merged'}`",
        f"- commit: `{resolved.get('commit')}`",
        f"- headSha: `{resolved.get('headSha')}`",
        f"- targetBranch: `{resolved.get('targetBranch')}`",
        f"- prUrl: `{resolved.get('prUrl') or existing_pr.get('url') or 'unknown'}`",
        '', '## Evidence',
        '- verification: the accepted attempt archive `verification.json`',
        '- report: this file',
        '- session: retained for closeout; no physical deletion',
        '- workspace: archived only when the enqueued request and live policy both allow `archiveAfter`',
    ]
    return '\n'.join(lines) + '\n'


class Round:
    """Own one tick's runtime, store and report.

    Reconciliation supplies held/observed_occupants before collect publishes
    the snapshot. Only a successful check_candidate supplies a candidate for
    commit_prepare, commit_request and launch.
    """

    candidate: launching.LaunchCandidate

    def __init__(self, args, transport, clock, monotonic, sleep):
        self.args, self.transport, self.clock = args, transport, clock
        self.policy = project_policy_config(args)
        self.goal_judge = goal_judge_config(args)
        self.monotonic, self.sleep = monotonic, sleep
        self.root = ops.state_root(args.state_dir)
        rpc.require(not any((p / '.git').exists() for p in (self.root, *self.root.parents)),
                    'state_dir_in_checkout')
        rpc.prepare_state_directory(self.root)
        info = self.root.stat()
        rpc.require(info.st_uid == os.getuid() and not info.st_mode & 0o077,
                    'private_state_dir_required')
        self.execute = getattr(args, 'execute', False)
        self.reconcile_only = getattr(args, 'reconcile_only', False)
        self._capabilities = None
        if self.execute:
            self.store = scheduler.open_store(self.root, clock=clock)
            launch_path = getattr(args, 'launch_file', None)
            if launch_path and Path(launch_path).is_file():
                launch_doc = json.loads(Path(launch_path).read_text())
                if isinstance(launch_doc, dict) and 'projectPolicy' in launch_doc:
                    project_policy.save_for_state_dir(self.root, self.policy)
        elif self.reconcile_only and (self.root / scheduler.STORE_RELATIVE).is_file():
            # Reconcile-only syncs an existing scheduler store but must never
            # fabricate one beside a ledger-only state directory.
            self.store = scheduler.open_store(self.root, clock=clock)
        else:
            self.store = None
        mode = 'reconcile-only' if self.reconcile_only else ('execute' if self.execute else 'dry-run')
        self.report = {'mode': mode, 'reconciliation': []}
        # Set by collect(); a scheduler early-return (e.g. runtime mismatch)
        # never reaches it, and post-round readers must tolerate that.
        self.snapshot = None

    def read(self, method, params):
        response = self.transport(self.args.metadata, self.args.runtime_id, method, params,
                                  self.args.status_timeout)
        rpc.require(response.get('ok') is True and isinstance(response.get('result'), dict),
                    method + '_unavailable')
        return response['result']

    def _status_capabilities(self):
        """status.get capabilities, read once per round; [] when unreadable."""
        if self._capabilities is None:
            try:
                result = self.read('status.get', {})
            except (OSError, ValueError, KeyError, TypeError):
                result = {}
            advertised = result.get('capabilities')
            self._capabilities = ([item for item in advertised if isinstance(item, str)]
                                  if isinstance(advertised, list) else [])
        return self._capabilities

    def observe(self, request, known, *, probe_identity=False, runtime_adopted=False):
        return reconciliation.observe(self, request, known, probe_identity=probe_identity,
                                      runtime_adopted=runtime_adopted)

    def reconcile(self):
        return reconciliation.reconcile(self)

    def settle(self, row, attempt, facts):
        return settlement.settle(self, row, attempt, facts)

    def collect(self):
        # AE-G1: load the goals store once per round and bind the same
        # document to the relevance judge, the saved snapshot and the plan.
        try:
            auth_document = json.loads(Path(self.args.authorization_file).read_text())
        except (OSError, ValueError, TypeError):
            auth_document = None
        repo = auth_document.get('repo') if isinstance(auth_document, dict) else None
        goals_doc, goals_error = goals_module.load_for_plan(self.root, repo=repo)
        state = ops.collect_status(self.root, policy=self.policy, at=self.clock())
        occupied = {entry['scheduler']['attemptId'] for entry in state['tasks']
                    if entry['scheduler'] and (entry['scheduler']['slot'] == 'held'
                                               or entry['scheduler']['reservation'] == 'held')}
        # Leave a tick boundary after reconciliation releases an occupant.
        blocked = (bool(self.observed_occupants - ops.occupied_task_keys(state))
                   or ops.unattributed_occupancy(state)) or any(
            item.get('error') and item['attemptId'] in occupied
            for item in self.report['reconciliation'])
        planning_store = self.store
        if planning_store is None and state['scheduler']['present']:
            planning_store = scheduler.SchedulerStore(self.root, clock=self.clock, read_only=True)

        # Issue #821: local scheduler state can already prove this round
        # cannot launch anything. Skip the remote snapshot (issue listing,
        # quota recommend, goals judge) and hand _round a marker snapshot
        # that reproduces the same no_launch/paused result. An expired or
        # invalid authorization expiry falls through to collect_snapshot,
        # which owns those refusals.
        if (self.execute and planning_store is not None
                and isinstance(auth_document, dict)):
            expires_at = auth_document.get('expiresAt')
            expires_ok = expires_at is None or (
                type(expires_at) is int and self.clock() < expires_at)
            if expires_ok:
                policy_auth = {key: value for key, value in auth_document.items()
                               if key not in ('schedulerCapacity', 'parallelConstraint')}
                policy = planning_store.planning_policy(
                    policy_auth, blocked=blocked,
                    runtime_id=self.args.runtime_id)
                capacity = policy.get('schedulerCapacity') or {}
                reason = capacity.get('reason')
                if reason in scheduler.COLLECT_SHORT_CIRCUIT_REASONS:
                    self.snapshot = {
                        'at': self.clock(),
                        'authorization': policy,
                        'schedulerCapacity': capacity,
                        'schedulerOccupancyBlocked': blocked,
                        'schedulerShortCircuit': reason,
                        'schedulerShortCircuitPool': capacity.get('poolId'),
                        'issues': [],
                        'goalsDocument': goals_doc,
                        'goalsError': goals_error,
                    }
                    return self.snapshot

        def resolver(authorization):
            if planning_store is not None:
                return planning_store.planning_policy(
                    authorization, blocked=blocked, runtime_id=self.args.runtime_id)
            if blocked:
                return {**authorization, 'schedulerCapacity':
                        scheduler.occupancy.capacity({}, [], blocked=True)}
            return authorization
        self.snapshot = plan.collect_snapshot(
            self.args, self.transport, lambda: self.clock() / 1000,
            goals=goals_doc, goals_error=goals_error, state_dir=self.root,
            judge_config=self.goal_judge, policy_resolver=resolver, write_cache=self.execute)
        self.snapshot['schedulerOccupancyBlocked'] = blocked
        authorization = self.snapshot['authorization']
        if authorization.get('repo') != repo and goals_doc is not None:
            # The authorization file may have been mutated concurrently; never
            # apply a store tagged for a different repo than the snapshot.
            if goals_module.stored_repo(self.root) != authorization.get('repo'):
                goals_doc, goals_error = None, 'goals_repo_mismatch'
                # Keep the frozen snapshot's embedded copy in step so the
                # scheduler's launch plan binds the same corrected document.
                self.snapshot['goalsDocument'] = None
                self.snapshot['goalsError'] = 'goals_repo_mismatch'
        preview = plan.planner.build_plan(self.snapshot,
                                          goals=goals_doc, goals_error=goals_error)
        path = self.root / ('snapshot-%s.json' % uuid.uuid4().hex)
        rpc.record_exclusive(path, {'snapshot': self.snapshot, 'plan': preview,
                                    'reconciliation': self.report['reconciliation']})
        self.report.update(snapshotPath=str(path), plan=preview)
        return self.snapshot

    # ------------------------------------------- task-tier label backfill (#555)

    def _task_tier_label_backfill_enabled(self):
        authorization = (self.snapshot or {}).get('authorization')
        return isinstance(authorization, dict) \
            and authorization.get('autoLabelTaskTier') is True

    def _task_tier_label_candidates(self):
        """(number, tier) pairs the judge tiered and no valid label covers.

        ``task_tier.judge_tier`` whitelists the ``goalJudgement.taskTier``
        side output, so only a contract-valid hint ever reaches the write
        path. Any valid ``task-tier:*`` label in the snapshot — even a
        conflicting set — excludes the issue: the backfill fills gaps, it
        never arbitrates an existing classification.
        """
        candidates = []
        for issue in (self.snapshot or {}).get('issues') or []:
            if not isinstance(issue, dict):
                continue
            number = issue.get('number')
            if type(number) is not int or number <= 0:
                continue
            hint = task_tier.judge_tier(issue)
            if hint is None:
                continue
            valid, _invalid = task_tier.tier_labels(issue.get('labels') or [])
            if valid:
                continue
            candidates.append((number, hint[0]))
        return candidates

    def _task_tier_label_gate(self):
        """Live authorization proof required before any label write.

        The scheduler validates the same facts inside ``_round``, but the
        backfill runs after it returns — re-check at write time so an expired
        or mismatched authorization can never authorize a GitHub write.
        """
        auth = self.store.authorization() if self.store is not None else None
        snapshot_auth = (self.snapshot or {}).get('authorization') or {}
        if not isinstance(auth, dict):
            return 'authorization_missing'
        if auth.get('repo') != snapshot_auth.get('repo') \
                or auth.get('providerIdentity') != snapshot_auth.get('providerIdentity'):
            return 'authorization_identity_mismatch'
        if auth.get('runtimeId') != self.args.runtime_id:
            return 'runtime_identity_mismatch'
        if type(auth.get('deadlineAt')) is not int \
                or self.clock() >= auth['deadlineAt']:
            return 'authorization_expired'
        return None

    def _task_tier_label_write_guard(self):
        """Per-write revalidation run inside ``backfill_tier``.

        A batch of up to ``TASK_TIER_LABEL_BACKFILL_LIMIT`` writes can span
        many slow live reads, so authorization is re-checked — live store
        row plus the plan authorization's own ``expiresAt`` — immediately
        before every ``github.updateIssue``, not once per tick.
        """
        reason = self._task_tier_label_gate()
        if reason is not None:
            return reason
        expires_at = ((self.snapshot or {}).get('authorization') or {}) \
            .get('expiresAt')
        if expires_at is not None:
            if type(expires_at) is not int:
                return 'authorization_expires_at_invalid'
            if self.clock() >= expires_at:
                return 'authorization_expired'
        return None

    def _backfill_task_tier_labels(self):
        """Opt-in ``goals.judge`` taskTier → ``task-tier:*`` label write.

        ``--dry-run`` records preview entries through the same read path and
        never writes; ``--execute`` writes through ``task_tier.backfill_tier``
        — the single label write path — behind the authorization gate above.
        Every per-issue outcome, including failures, lands in
        ``report['taskTierLabelBackfill']`` and never blocks the tick.
        """
        if not self._task_tier_label_backfill_enabled():
            return
        candidates = self._task_tier_label_candidates()
        snapshot_auth = (self.snapshot or {}).get('authorization') or {}
        repo = snapshot_auth.get('repo')
        # Issue #752: the label write path is the Orca github.updateIssue RPC;
        # a gitea authorization has no equivalent write grant here, so the
        # backfill reports an explicit skip instead of per-issue RPC failures.
        if ((snapshot_auth.get('providerIdentity') or {}).get('provider')
                or 'github') != 'github':
            self.report['taskTierLabelBackfill'] = {
                'mode': 'execute' if self.execute else 'preview',
                'skipped': 'provider_label_write_unsupported',
                'candidates': len(candidates), 'results': []}
            return
        summary = {'mode': 'execute' if self.execute else 'preview',
                   'limit': TASK_TIER_LABEL_BACKFILL_LIMIT,
                   'candidates': len(candidates), 'results': []}
        if self.execute:
            reason = self._task_tier_label_gate()
            if reason is not None:
                summary['skipped'] = reason
                self.report['taskTierLabelBackfill'] = summary
                return
        for number, tier in candidates[:TASK_TIER_LABEL_BACKFILL_LIMIT]:
            label_args = Namespace(repo=repo, issue=number, tier=tier,
                                   metadata=self.args.metadata,
                                   runtime_id=self.args.runtime_id,
                                   timeout=self.args.timeout,
                                   execute=self.execute)
            try:
                outcome = task_tier.backfill_tier(
                    label_args, self.transport, tier=tier, execute=self.execute,
                    write_guard=(self._task_tier_label_write_guard
                                 if self.execute else None))
            except Exception as error:
                # A label failure is evidence for this round, never a reason
                # to fail dispatch or reconciliation (issue #555).
                outcome = {'ok': False, 'issue': number, 'tier': tier,
                           'status': 'error',
                           'reason': getattr(error, 'code', None)
                           or type(error).__name__}
            summary['results'].append(outcome)
            if outcome.get('status') == 'skipped' and outcome.get('reason'):
                # Authorization lapsed mid-batch: record and stop remaining
                # writes rather than continuing on a stale proof.
                summary['stopped'] = outcome['reason']
                break
        summary['capped'] = len(candidates) > TASK_TIER_LABEL_BACKFILL_LIMIT
        self.report['taskTierLabelBackfill'] = summary

    def check_candidate(self, request, auth, recommended):
        """Side-effect-free candidate gate for the bounded scheduler loop.

        Everything here is a read or an evidence/cache write that must stay
        timely (pool pause, dependency/retry evidence). Launch-side effects —
        the issue brief and mentor context — moved to ``commit_prepare``,
        which runs once for the selected candidate (issue #566).
        """
        scheduler.require(not self.snapshot['schedulerOccupancyBlocked'], 'active_claim_held')
        constraint = self.snapshot['authorization'].get('parallelConstraint')
        stops = blocking_stops(self.store.active_stops(), request)
        if stops:
            raise scheduler.SchedulerError(stops[0]['code'], stops[0])
        scheduler.require(self.args.launch_file, 'launch_file_required')
        scheduler.require(self.snapshot['authorization'].get('writeScope', 'worktree') == 'worktree',
                          'authorization_write_scope_invalid')
        scheduler.require(CAPABILITIES <= set(self.snapshot['capabilities']), 'capability_missing')
        config = json.loads(Path(self.args.launch_file).read_text())
        try:
            repo = self.read('repo.show', {'repo': request['repo']})['repo']
            rpc.require(repo['id'] == request['repo'][3:] and not repo.get('connectionId')
                        and repo.get('projectHostSetupId') == config.get('projectHostSetupId'),
                        'repo_identity_mismatch')
            provider = ((request.get('providerIdentity') or {}).get('provider')
                        or 'github')
            if provider == 'gitea':
                # Issue #752: re-read the issue through the same Forgejo
                # source the plan used; auth/transport failures surface as
                # SchedulerError codes, never as a silent pass.
                try:
                    gitea = issue_source.GiteaSource.for_authorization(
                        self.snapshot['authorization'])
                    item = gitea.issue_item(request['issue'])
                    if not isinstance(item, dict):
                        item = {}
                except issue_source.IssueSourceError as error:
                    raise RpcError(str(error), code=error.code)
                except ValueError as error:
                    raise RpcError(str(error), code=getattr(error, 'code', None))
            else:
                item = self.read('github.workItem', {'repo': request['repo'], 'type': 'issue',
                                                     'number': request['issue']})
            observed_state = item.get('state') if isinstance(item, dict) else None
            if (self.store is not None and isinstance(observed_state, str)
                    and observed_state.strip().casefold() in ('open', 'closed')):
                self.store.record_dependency_states(
                    request['repo'],
                    [{'issue': request['issue'], 'state': observed_state.strip().casefold(),
                      'source': 'prepare_issue', 'observedAt': self.clock()}],
                    at=self.clock())
            frozen = next(i for i in self.snapshot['issues'] if i['number'] == request['issue'])
            rpc.require(item.get('state') == 'open' and item.get('type') == 'issue'
                        and all(item.get(k) == frozen[k] for k in ('number', 'url', 'title', 'labels'))
                        and not item.get('assignees'), 'issue_changed')
            listing = self.read('worktree.list', {'repo': request['repo'],
                                                  'limit': self.args.worktree_limit,
                                                  'includeArchived': False})
            rpc.require(complete(listing), 'worktree_scope_incomplete')
            # Same scope as auto_evolve_plan._worktree_index: archived rows never
            # count as already_bound, even if an old host ignores the filter.
            # Issue #752: a linkedWorkItem bound under a different provider
            # (github vs gitea) is a different issue number space and must not
            # block this request; the provider-less legacy linkedIssue still
            # blocks conservatively.
            rpc.require(not any(not t.get('isArchived') and (
                                t.get('linkedIssue') == request['issue'] or
                                ((t.get('linkedWorkItem') or {}).get('number')
                                 == request['issue']
                                 and (t.get('linkedWorkItem') or {}).get('provider')
                                 in (None, provider)))
                                for t in listing['worktrees']), 'already_bound')
            baseline = resolve_baseline(config, repo, self.clock)
            launch_config = {**config, 'baseBranch': baseline['sha'],
                             'projectPolicy': self.policy}
            params = create_params(request, auth, launch_config)
            # A mentored create carries only the bootstrap prompt; the real
            # Worker prompt (task + checkpoint contract) is delivered after
            # the pair exists, so keep the full text for launch().
            task_text = task_prompt(request, auth, launch_config, params['name'])
            # Persist what was actually used so reconciliation never resolves a moving ref.
            request['settle'] = {
                'archiveDir': str(Path(config['archiveDir']) / params['name']),
                'baseBranch': baseline['sha']}
            if request.get('launchMode') == 'mentored':
                # First-plan-gate supervision thresholds ride the request so
                # launch and every reconcile tick see the same values (#706).
                request['mentorWatch'] = mentor_watch_config(
                    config.get('mentorWatch'))
            # Legacy per-issue intent files are read-only evidence (issue
            # #565): a new attempt may proceed only when the bound attempt is
            # ledger-terminal with retry permission; a terminal denial is an
            # explicit exclusion and anything unreadable or still live is
            # reconcile-only, never a silent retry.
            legacy = ledger.legacy_intent_state(self.root, params)
            if legacy.get('state') != 'absent' and legacy.get('retryable') is not True:
                sched_bound = legacy.get('schedulerState') is not None
                if (legacy.get('excluded') or not sched_bound):
                    # Explicit exclusion, unreadable/corrupt evidence, or a
                    # scheduler-absent attempt whose workspace disposition can
                    # never be proven: reconcile-only, never a silent retry.
                    raise scheduler.SchedulerError(
                        legacy.get('excludedReason') or 'intent_reconcile_required')
                # Scheduler-bound but disposition not yet proven: the
                # generation gate below re-derives the verdict and may satisfy
                # it with fresh read-only observations.
            # The generation/retry gate is read-only here: it decides whether
            # this candidate may reserve at all, and missing disposition or
            # process proofs are satisfied only by fresh host observations.
            gate = self.store.retry_gate(request['taskKey'])
            if not gate['allowed'] and gate['reason'] in (
                    'workspace_undisposed', 'process_not_terminated'):
                self._probe_retry_evidence(gate)
                gate = self.store.retry_gate(gate['taskKey'])
            rpc.require(gate['allowed'], gate['reason'])
            tier = task_tier_decision(frozen, config)
            admission_tier = tier
            if request.get('launchMode') == 'mentored':
                worker_tier = plan.planner.mentored_worker_tier(tier.get('tier'))
                if worker_tier != tier.get('tier'):
                    admission_tier = {**tier, 'tier': worker_tier,
                                      'reason': 'mentored_worker_step_down'}
            admission = rpc.refill_candidate(
                self.args, params, self.transport,
                request.get('autoEvolveCandidate'),
                task_tier_decision=admission_tier,
                pool_constraint=constraint,
                recorded_task_tier_decision=(tier if admission_tier is not tier else None))
            rpc.require(admission and admission['candidate'] == {
                k: recommended[k] for k in rpc.CANDIDATE_FIELDS}, 'recommendation_changed')
            mentor_admission = None
            if constraint and request.get('launchMode') == 'mentored':
                mentor = request['mentor']
                mentor_admission = rpc.refill_candidate(
                    self.args, {'startupAgent': mentor['agent']}, self.transport,
                    mentor, task_tier_decision=tier, bind=False)
        except RpcError as error:
            code = getattr(error, 'code', None)
            if code:
                detail = error.details if error.details is not None else str(error)
                raise scheduler.SchedulerError(code, detail) from error
            raise scheduler.SchedulerError(str(error)) from error
        at = self.clock()
        age = scheduler._max_snapshot_age(self.snapshot)
        decided = admission['decidedAt']
        scheduler.require(type(decided) is int and 0 <= at - decided <= age, 'snapshot_expired')
        reasons = scheduler._window_reasons(admission['snapshot'], auth['scope'], at, age,
                                            pool_id=request['poolId'], constraint=constraint)
        if reasons:
            code = reasons[0]['code']
            self.store.pause(scope='pool', target=request['poolId'], code=code, reason=code)
            self.store._record_ledger_snapshot(
                auth=auth, recommended=recommended,
                attempt_id='quota-blocked:%s:%s' % (auth['authId'], request['poolId']),
                phase='closing', pool_snapshot=admission['snapshot'], at=at)
            raise scheduler.SchedulerError(code, {'scope': 'pool',
                                                  'target': request['poolId'],
                                                  'code': code})
        self.candidate = launching.LaunchCandidate(
            params=params, admission=admission, baseline=baseline, auth=auth,
            repo=repo, task_text=task_text)
        if mentor_admission is not None:
            decided = mentor_admission['decidedAt']
            scheduler.require(type(decided) is int and 0 <= at - decided <= age, 'snapshot_expired')
            return admission['snapshot'], mentor_admission['snapshot']
        return admission['snapshot']

    def commit_prepare(self, request, *, auth, recommended, attempt_id,
                       pool_snapshot):
        """Post-selection commit preparation (issue #566).

        Runs once for the candidate that won the bounded loop, after the
        scheduler reserve: the issue brief is the launch's private side
        effect and must exist before the prompt naming it can be sent, so a
        failed write refuses here and the reservation is aborted.
        """
        config = json.loads(Path(self.args.launch_file).read_text())
        frozen = next(i for i in self.snapshot['issues']
                      if i['number'] == request['issue'])
        normalized = plan.planner.normalize_snapshot(self.snapshot)
        brief = issue_brief_text(
            frozen, frozen_at=self.snapshot['at'],
            input_digest=plan.planner.digest(plan.planner.canonical(normalized)))
        try:
            issue_brief_path = materialize_issue_brief(
                config['workDir'], self.candidate.params['name'], brief)
        except (OSError, ValueError) as error:
            raise scheduler.SchedulerError('issue_brief_write_failed',
                                           type(error).__name__) from error
        self.report['issueBrief'] = str(issue_brief_path)
        if request.get('launchMode') == 'mentored':
            repo = self.candidate.repo or {}
            self.candidate.mentor_context = {
                'issueUrl': request.get('url'), 'repoPath': repo.get('path'),
                'baseRef': self.candidate.baseline['sha'],
                'briefPath': str(issue_brief_path),
                'archiveDir': request['settle']['archiveDir'],
                'deadlineAt': auth.get('deadlineAt')}

    def _probe_retry_evidence(self, gate):
        """Satisfy missing retry proofs with fresh read-only observations.

        Only host-attested facts are recorded: a workspace row observed
        ``isArchived`` inside a complete listing, or ``isRunningAgent is
        False`` on the recorded terminal. A gone handle, an absent workspace
        row, a timeout or a cancel request records nothing and the gate stays
        denied (issue #565).
        """
        prev = self.store.attempt(gate.get('prevAttemptId'))
        if prev is not None:
            self._probe_retry_attempt(prev)

    def _probe_retry_attempt(self, prev):
        worktree = (prev or {}).get('worktree') or {}
        wid = worktree.get('id')
        handle = worktree.get('agentTerminalHandle')
        repo = (prev or {}).get('repo')
        workspace = process = None
        if isinstance(wid, str) and wid and isinstance(repo, str) and repo:
            try:
                listing = self.read('worktree.list', {
                    'repo': repo, 'limit': self.args.worktree_limit,
                    'includeArchived': True})
                if complete(listing):
                    match = next((tree for tree in listing.get('worktrees') or []
                                  if isinstance(tree, dict)
                                  and tree.get('id') == wid), None)
                    if isinstance(match, dict) and match.get('isArchived') is True:
                        workspace = {'disposition': 'archived',
                                     'proof': 'worktree.list isArchived'}
            except (OSError, ValueError, KeyError, TypeError):
                pass
        if isinstance(handle, str) and handle:
            try:
                status = rpc.read_agent_status(self.args, handle, self.transport)
                if status.get('isRunningAgent') is False:
                    process = {'state': 'exited',
                               'proof': 'terminal.agentStatus isRunningAgent=false'}
            except (OSError, ValueError, KeyError, TypeError):
                pass
        if workspace is None and process is None:
            return
        self.store.record_retry_evidence(prev['attemptId'],
                                         workspace=workspace, process=process,
                                         at=self.clock())

    def _probe_retry_evidence_sweep(self):
        """Record retry proofs for terminal attempts outside the candidate path.

        Operator retry approval (issue #592) requires the isolation proofs
        *before* it can succeed, but a failed task is excluded from planning
        while ``allowAutoRetry`` is unset — so the per-candidate probe in
        ``check_candidate`` may never run for it. This bounded sweep probes
        the newest pending rows each execute tick, scoped to this runtime,
        and never lets a probe failure break the round.
        """
        if self.store is None or not self.execute:
            return
        try:
            pending = self.store.retry_evidence_pending(
                limit=8, runtime_id=self.args.runtime_id)
        except Exception:
            return
        for item in pending:
            try:
                row = self.store.attempt(item['attemptId'])
            except Exception:
                continue
            if row is None:
                continue
            try:
                self._probe_retry_attempt(row)
            except Exception:
                continue

    def commit_request(self, request, *, auth, recommended, attempt_id,
                       pool_snapshot):
        """Ledger reserve + immutable per-attempt intent, pre-start commit.

        Runs between the scheduler's SQLite ``reserve`` and ``start`` so a
        crash anywhere leaves either a provably-unsent Reserved row or a
        Starting row that reconciliation owns.
        """
        args = launching.create_args(self, request)
        try:
            refused = rpc.commit_attempt(args, self.candidate.params, self.candidate.admission,
                                         baseline=self.candidate.baseline)
        except ledger.LifecycleError as error:
            raise scheduler.SchedulerError(error.code, error.detail) from error
        except rpc.RpcError as error:
            raise scheduler.SchedulerError(str(error),
                                           getattr(error, 'details', None)) from error
        if refused is not None:
            raise scheduler.SchedulerError(
                refused.get('reason') or 'commit_refused', refused.get('detail'))

    def launch(self, request):
        return launching.launch(self, self.candidate, request)

    def _sync_task_deliveries(self):
        """Issue #623: bounded background delivery reconcile, execute mode only.

        Shares ``derive_task_flow``/``sync_task_delivery`` with the Center's
        manual refresh; local refs only, no remote probe. A sweep failure is
        isolated like the other post-round side paths — it never fails the
        tick itself.
        """
        try:
            result = taskflow.sync_pending(
                self.root, at=self.clock(), policy=self.policy,
                actor='system:tick')
        except Exception:
            return
        if result.get('merged') or result.get('pending'):
            self.report['taskDeliverySync'] = result

    def _sync_mentor_fixes(self):
        """Issue #830: bounded mentor-fix sweep, execute mode only.

        Advances authorized fix campaigns — dispatch to the pair Mentor
        (or a substitute when the Worker still lives), progress probes and
        the auto re-verification gate. Post-round and failure-isolated like
        ``_sync_task_deliveries``; a sweep failure never fails the tick.
        """
        if not self.execute:
            return
        try:
            import auto_evolve_mentor_fix as mentor_fix
            channel = mentor_fix.make_channel(self)
        except Exception:
            channel = (None, None)
        try:
            result = taskflow.sync_mentor_fixes(
                self.root, at=self.clock(), policy=self.policy,
                actor='system:tick', dispatch=channel[0], probe=channel[1])
        except Exception:
            return
        if result.get('advanced') or result.get('pending'):
            self.report['mentorFixSync'] = result

    def _delivery_archive_root(self, request):
        """The executing host's evidence archive root, or None when unproven."""
        try:
            frame = self.transport(self.args.metadata, self.args.runtime_id,
                                   'taskWorkbench.deliverArchiveRoot',
                                   {'worktree': request.get('worktree')},
                                   delivery_launch.READ_TIMEOUT)
        except Exception:
            return None
        if not isinstance(frame, dict) or frame.get('ok') is False:
            return None
        result = frame.get('result')
        root = result.get('archiveRoot') if isinstance(result, dict) else None
        return root if isinstance(root, str) and root.strip() else None

    def _delivery_report(self, task_key, state, task_dir):
        """Prefer the worker's report.md; otherwise write the ledger report."""
        request = state.get('request') or {}
        archive_dir = delivery_launch._attempt_archive_dir(
            task_dir, request.get('attemptId'))
        if isinstance(archive_dir, str) and archive_dir:
            candidate = Path(archive_dir) / 'report.md'
            if candidate.is_file():
                return str(candidate)
        path = (Path(self.root) / 'delivery-queue' / 'reports' /
                ('%s-%s.md' % (task_key, state.get('requestKey') or 'request')))
        _write_text_atomic(path, _delivery_report_text(task_key, state))
        return str(path)

    def _delivery_closeout_archive(self, task_key, request, task, verification,
                                   archive_dir, evidence_box):
        """Build the required evidence archive provider, or None when unset."""
        archive_root = self._delivery_archive_root(request)
        if archive_root is None:
            return None
        issue = task.get('issue')
        title = task.get('title')
        repo_path = delivery_launch._worktree_path(request.get('worktree'))

        def archive(request_arg, record, report_path):
            if not verification:
                raise delivery_closeout.CloseoutError(
                    'verification_missing', archive_dir)
            if not (type(issue) is int and issue > 0
                    and isinstance(title, str) and title.strip()
                    and isinstance(repo_path, str) and repo_path):
                raise delivery_closeout.CloseoutError(
                    'delivery_archive_identity_missing', task_key)
            provider = delivery_closeout.FileEvidenceArchive(
                archive_root, issue, title.strip(), request_arg.get('worktree'),
                repo_path, report_path, verification)
            result = provider(request_arg, record, report_path)
            evidence_box['result'] = result
            return result

        return archive

    def _delivery_workspace_archive(self, task_key, evidence_box):
        """Optional ``archiveAfter``: archive the row and declare the evidence."""
        def workspace_archive(request, record):
            evidence = evidence_box.get('result') or {}
            if not evidence:
                folded = delivery_closeout.closeout_state(self.root, task_key) \
                    or {}
                section = (folded.get('sections') or {}).get('evidence')
                evidence = section if isinstance(section, dict) else {}
            archive_path = evidence.get('path')
            params = {'worktree': request.get('worktree'), 'isArchived': True}
            if isinstance(archive_path, str) and archive_path:
                params['evidenceArchive'] = {
                    'state': 'directory', 'path': archive_path,
                    'declaredAt': self.clock(), 'verifiedAt': None}
            frame = self.transport(self.args.metadata, self.args.runtime_id,
                                   'worktree.set', params,
                                   delivery_launch.READ_TIMEOUT)
            if not isinstance(frame, dict) or frame.get('ok') is False:
                error = frame.get('error') if isinstance(frame, dict) else None
                error = error if isinstance(error, dict) else {}
                raise delivery_closeout.CloseoutError(
                    error.get('code') or 'workspace_archive_failed',
                    error.get('message'))
            result = frame.get('result')
            worktree = result.get('worktree') if isinstance(result, dict) else None
            if not isinstance(worktree, dict) or worktree.get('isArchived') is not True:
                raise delivery_closeout.CloseoutError(
                    'workspace_archive_unverified', worktree)
            return {'state': 'archived', 'isArchived': True,
                    'path': archive_path, 'comment': evidence.get('comment')}

        return workspace_archive

    def _settle_delivery_closeout(self, entry, policy):
        """Run one post-merge claim through AD5 with host-resolved providers."""
        task_key = entry['taskKey']
        state = delivery_queue.delivery_state(self.root, task_key) or {}
        request = state.get('request') or {}
        task_dir, _events = delivery_queue._task_state(self.root, task_key)
        task = ledger._read(task_dir / 'task.json')
        archive_dir = delivery_launch._attempt_archive_dir(
            task_dir, request.get('attemptId'))
        verification = []
        if isinstance(archive_dir, str) and archive_dir:
            candidate = Path(archive_dir) / 'verification.json'
            if candidate.is_file():
                verification = [str(candidate)]
        report = self._delivery_report(task_key, state, task_dir)
        evidence_box = {}
        archive = self._delivery_closeout_archive(
            task_key, request, task, verification, archive_dir, evidence_box)
        return delivery_closeout.settle_claimed(
            self.root, task_key, entry, policy=policy, at=self.clock(),
            archive=archive, workspace_archive=self._delivery_workspace_archive(
                task_key, evidence_box),
            report=report)

    @staticmethod
    def _normalize_repo_id(repo):
        if not isinstance(repo, str) or not repo.strip():
            return None
        value = repo.strip()
        return value[3:] if value.startswith('id:') else value

    @classmethod
    def _delivery_queue_stops(cls, stops, target_repo):
        """Classify active stops for the delivery queue sweep (issue #761).

        Follows ``auto_evolve_tick_rpc.blocking_stops`` scope semantics:
        - ``global``, ``user``, or missing/unknown scope blocks all new launches.
        - ``repo`` blocks new launches only when its target matches
          ``target_repo`` (with or without ``id:`` prefix).
        - ``path`` blocks new launches only for its targeted ``taskKey``.
        - ``pool`` does not block the delivery queue.
        """
        target_id = cls._normalize_repo_id(target_repo)
        queue_stops = []
        path_stops = set()
        for stop in stops or []:
            if not isinstance(stop, dict):
                continue
            scope = stop.get('scope')
            if scope == 'pool':
                continue
            if scope == 'path':
                target = stop.get('target')
                if isinstance(target, str) and target:
                    path_stops.add(target)
                continue
            if scope == 'repo':
                if target_id is not None \
                        and cls._normalize_repo_id(stop.get('target')) == target_id:
                    queue_stops.append(stop)
                continue
            queue_stops.append(stop)
        return queue_stops, path_stops

    def _sync_delivery_queue(self):
        """Issue #698 AD3: delivery queue sync + mutex claims, execute only.

        Post-round and failure-isolated like ``_sync_task_deliveries``.
        Unrelated ``pool`` / ``path`` / other-repo stops never block the sweep;
        a global/user stop or a ``repo`` stop matching the policy's target
        repo suppresses merge-train staging and new delivery launches while
        still allowing already-merged deliveries to resolve and finish
        deterministic post-merge closeout (issue #761).
        """
        if not self.execute:
            return
        result = self.report.get('result')
        if isinstance(result, dict) and result.get('reason') == 'writer_busy':
            return
        stops = self.report.get('stops') or []
        try:
            policy = delivery_queue.resolve_policy(
                self.root, launch_file=getattr(self.args, 'launch_file', None),
                host_config=getattr(self.args, 'host_config', None))
        except Exception as error:
            queue_stops, _ = self._delivery_queue_stops(stops, None)
            if queue_stops:
                return
            self.report['deliveryQueueSync'] = {
                'skipped': getattr(error, 'code', None)
                or type(error).__name__}
            return
        if not policy['enabled']:
            # Still stamp the disabled->enabled watermark edge: acceptances
            # during a disabled gap must land on backlog after re-enable.
            try:
                delivery_queue.ensure_watermark(self.root, policy, self.clock())
            except Exception:
                pass
            return
        target = policy.get('target') if isinstance(policy, dict) else None
        target_repo = target.get('repo') if isinstance(target, dict) else None
        queue_stops, path_stops = self._delivery_queue_stops(stops, target_repo)
        allow_launch = not queue_stops
        # Issue #703 AD8: when the policy carries a mergeTrain block, stage
        # proven PR deliveries through the peer Merge Train first — enqueue,
        # one train tick, then journal write-back — so a merge_ok settled
        # this sweep is already `merged` and claimable for closeout below.
        # Failure-isolated like every other post-round side path.
        merge_train_outcome = None
        if allow_launch:
            try:
                merge_train_outcome = merge_train_sync.sync(
                    self.root, policy=policy, at=self.clock(),
                    launch_file=getattr(self.args, 'launch_file', None),
                    host_config=getattr(self.args, 'host_config', None))
            except Exception as error:
                merge_train_outcome = {'enabled': True,
                                       'error': getattr(error, 'code', None)
                                       or type(error).__name__}
        try:
            outcome = delivery_queue.sync_pending(
                self.root, policy=policy, at=self.clock(),
                actor='system:tick',
                holder='tick:%s' % getattr(self.args, 'runtime_id', 'unknown'),
                allow_launch=allow_launch,
                skip_launch_tasks=path_stops)
        except Exception:
            return
        # Issue #699 AD4: each fresh launch claim goes through the shared
        # executor; Issue #700 AD5: a post-merge claim (including a
        # blocked-after-merge reclaim) runs the closeout instead. One item's
        # failure never blocks the rest of the sweep.
        launches = []
        closeouts = []
        for entry in outcome.get('claimed') or []:
            # `already` is a same-holder re-entry: the lease is live and the
            # original launch/closeout owns it — never a second one.
            if entry.get('already'):
                continue
            if entry.get('postMerge'):
                try:
                    result = self._settle_delivery_closeout(entry, policy)
                except Exception as error:
                    result = {'state': 'error',
                              'error': getattr(error, 'code', None)
                              or type(error).__name__}
                closeouts.append({'taskKey': entry['taskKey'], **result})
                continue
            try:
                result = delivery_launch.launch_claimed(
                    self.root, entry['taskKey'], entry,
                    policy_resolver=lambda: delivery_queue.resolve_policy(
                        self.root,
                        launch_file=getattr(self.args, 'launch_file', None),
                        host_config=getattr(self.args, 'host_config', None)),
                    store=self.store,
                    transport=self.transport,
                    metadata=self.args.metadata,
                    runtime_id=self.args.runtime_id,
                    at=self.clock())
            except Exception as error:
                result = {'launched': False,
                          'error': getattr(error, 'code', None)
                          or type(error).__name__}
            launches.append({'taskKey': entry['taskKey'], **result})
        if launches:
            outcome['launches'] = launches
        if closeouts:
            outcome['closeouts'] = closeouts
        if merge_train_outcome is not None \
                and merge_train_outcome.get('enabled'):
            outcome['mergeTrain'] = {
                key: merge_train_outcome[key]
                for key in ('enqueued', 'settled', 'blocked', 'train',
                            'settleError', 'error')
                if merge_train_outcome.get(key) not in (None, [], {})}
        if outcome.get('queued') or outcome.get('claimed') \
                or outcome.get('resolved') or outcome.get('pending') \
                or launches or closeouts or outcome.get('mergeTrain'):
            self.report['deliveryQueueSync'] = outcome

    def run(self):
        if self.reconcile_only:
            self.reconcile()
            self.report['held'] = self.held
            if self.store is not None:
                self.store.record_tick_event(
                    {'action': 'reconciled', 'reason': 'reconcile_only',
                     'at': self.clock()},
                    mode='reconcile-only',
                    reconciliation=self.report['reconciliation'],
                )
        elif self.store:
            self._probe_retry_evidence_sweep()
            result = self.store.tick(self.collect, facts=self.reconcile,
                                     prepare=self.check_candidate,
                                     finalize=self.commit_prepare,
                                     launch=self.launch, commit=self.commit_request,
                                     runtime_id=self.args.runtime_id,
                                     expected_period_ms=getattr(
                                         self.args, 'expected_period_ms', None),
                                     reconciliation=self.report['reconciliation'])
            if (isinstance(result, dict)
                    and result.get('reason') == 'writer_busy'):
                # Issue #566: a refused tick holds no lease and writes no
                # tick event, so the busy signal is observed lock-free.
                scheduler.record_writer_busy(self.store.directory,
                                             at=self.clock())
            status = self.store.status()
            self.report.update(result=result, stops=status['stops'], occupancy=status['occupancy'])
            # Issue #555: the scheduler has already validated authorization and
            # run its decision; judge-hint label writes are a post-round,
            # failure-isolated side path behind their own live gate.
            self._backfill_task_tier_labels()
            # Issue #623: same post-round, failure-isolated shape — the sweep
            # only records proven merge facts and never blocks the tick.
            self._sync_task_deliveries()
            # Issue #830: mentor-fix campaigns — dispatch/probe/gate, same
            # post-round isolation.
            self._sync_mentor_fixes()
            # Issue #698 AD3: delivery queue sync + mutex claims, gated on a
            # clean execute round.
            self._sync_delivery_queue()
        else:
            self.reconcile()
            self.collect()
            self.report['held'] = self.held
            # Dry-run preview of the same opt-in backfill: read-only planned
            # entries, never a GitHub write.
            self._backfill_task_tier_labels()
        return self.report


def run(argv=None, *, transport=call, clock=ledger.now_ms, monotonic=time.monotonic, sleep=time.sleep):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    for key in ('state-dir', 'metadata', 'runtime-id'):
        parser.add_argument('--' + key, required=True)
    parser.add_argument('--authorization-file',
                        help='Plan authorization JSON (required unless --reconcile-only)')
    parser.add_argument('--launch-file', help='Private single-agent handoff JSON for execution')
    parser.add_argument('--host-config', help='Orca auto-evolve-host.json (live.goals.judge)')
    parser.add_argument('--expected-period-ms', type=int, default=None,
                        help='Expected tick period in ms from the external schedule '
                             '(env AUTO_EVOLVE_TICK_PERIOD_MS); recorded on tick events, '
                             'never inferred when absent')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', dest='mode', action='store_const', const='dry-run')
    mode.add_argument('--execute', dest='mode', action='store_const', const='execute')
    mode.add_argument('--reconcile-only', dest='mode', action='store_const', const='reconcile-only')
    parser.set_defaults(mode='dry-run', timeout=60, limit=50, page=1, details_limit=20,
                        pr_limit=20, worktree_limit=200, status_timeout=rpc.DEFAULT_STATUS_TIMEOUT,
                        delivery_timeout=rpc.DEFAULT_DELIVERY_TIMEOUT,
                        delivery_poll=rpc.DEFAULT_DELIVERY_POLL,
                        identity_timeout=rpc.DEFAULT_IDENTITY_TIMEOUT)
    parsed = parser.parse_args(argv)
    if parsed.expected_period_ms is None:
        env_period = os.environ.get('AUTO_EVOLVE_TICK_PERIOD_MS')
        if env_period is not None:
            try:
                parsed.expected_period_ms = int(env_period)
            except ValueError:
                parsed.expected_period_ms = None
    parsed.execute = parsed.mode == 'execute'
    parsed.reconcile_only = parsed.mode == 'reconcile-only'
    if not parsed.reconcile_only and not parsed.authorization_file:
        parser.error('the following arguments are required: --authorization-file')
    return Round(parsed, transport, clock, monotonic, sleep).run()


if __name__ == '__main__':
    try:
        report = run()
        print(json.dumps(report, ensure_ascii=False))
        sys.exit(int(report.get('result', {}).get('state') == 'Unconfirmed'))
    except (ValueError, OSError, KeyError, TypeError, sqlite3.Error) as error:
        print(json.dumps({'error': getattr(error, 'code', None) or
                          (str(error) if isinstance(error, RpcError) else type(error).__name__)}),
              file=sys.stderr)
        sys.exit(1)
