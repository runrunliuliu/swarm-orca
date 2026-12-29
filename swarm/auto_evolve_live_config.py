"""Host-local live configuration for auto-evolve discovery & issue filing (#341).

Single source of truth: the `live` node of the host-private
`auto-evolve-host.json`. The Orca configuration page and the CLI both read and
write this node through the same request dispatcher, so the authorization and
policy boundary cannot drift between them or from the #339 live runner
(`swarm/auto_evolve_live.py`).

Canonical live contract:
- `live.authorization` {repo, enabled, paused, authorizedAt, expiresAt,
  dailyCap, kinds:{failure,efficiency,scheduler_fault}}; top-level
  `live.paused` mirrors
  `authorization.paused`. Auto-development authorization files are never read.
- `live.github.repo` and `live.sources.allowedRepos` mirror the whitelist.
- `live.reviewer` metadata plus a backend-generated `command` argv array
  targeting the trusted `auto_evolve_reviewer_adapter.py`. A renderer-supplied
  command is always overwritten, never trusted.
- `live.goals.judge` is optional. When configured it holds the fast-tier
  relevance judge metadata (`agent`, `model`, `reasoningEffort`,
  `timeoutSeconds`, `maxIssues`, `totalBudgetSeconds`) plus a backend-generated
  `command` argv array targeting `auto_evolve_goal_judge.py relevance`; a
  renderer-supplied command is overwritten just like the reviewer's. Absent
  (None) means no judge calls at all and the rule baseline is unchanged.
- `live.efficiency.policy` matches `normalize_policy`; `newCosts` entries are
  `{value, unit, basis:'estimate'}` or `'unknown'`; `qualityRisk` carries
  `verificationPlan` (string[]) and `checks`.
- `live.sources` covers all seven discovery agents (pi, codex, codex-ark, trae,
  agy, devin, codebuddy), `discoverSessions`, `sessionScope` and `allowedRepos`.

Invariants:
- Unknown top-level keys, other host sections, unknown keys inside `live` and
  existing sessionRoots entries survive every save. Writes are atomic (temp
  file + fsync + replace) and read back.
- Enabling auto-publish for the first time (authorizedAt and expiresAt both
  absent) grants 90 days. Opening the page, saving unrelated fields, resetting
  defaults, validation, or closing and reopening the switch after a prior grant
  never grants or extends authorization. Only an explicit `renew` extends it.
- Paused or expired authorization, a disabled kind switch or an empty target
  repo always blocks new publishing; type switches share one UTC-day quota
  through the issue registry; new issues carry auto-discovered + needs-triage.
- Unknown cost estimates stay `'unknown'` and are never treated as zero.
"""

import argparse
import copy
import hashlib
import json
import math
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

sys.dont_write_bytecode = True

LIVE_SCHEMA_VERSION = 1
DEFAULT_GRANT_DAYS = 90
DAY_MS = 24 * 60 * 60 * 1000
AUTO_LABELS = ('auto-discovered', 'needs-triage')
KINDS = ('failure', 'efficiency', 'scheduler_fault')
# scheduler_fault is opt-in: enabling the shared authorization never turns on
# the new fault type implicitly (#568).
KIND_DEFAULTS = {'failure': True, 'efficiency': True, 'scheduler_fault': False}
COST_KINDS = ('development', 'analysis', 'review', 'maintenance')
REASONING_EFFORTS = ('minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra')
PRIMARY_METRICS = ('time', 'tokens', 'amount')
SESSION_AGENTS = ('pi', 'codex', 'codex-ark', 'trae', 'agy', 'devin', 'codebuddy')
SESSION_SCOPES = ('repository', 'ledger')


def _devin_session_roots():
    """Devin CLI's transcript dir, mirroring orca's devin-usage-paths:
    absolute `DEVIN_HOME` override, `%APPDATA%\\devin\\cli` on Windows,
    `$XDG_DATA_HOME/devin/cli` (default `~/.local/share/devin/cli`) elsewhere."""
    override = os.environ.get('DEVIN_HOME', '').strip()
    if override and os.path.isabs(override):
        return [os.path.join(override, 'transcripts')]
    if os.name == 'nt':
        appdata = os.environ.get('APPDATA', '').strip() or os.path.join(
            os.path.expanduser('~'), 'AppData', 'Roaming')
        return [os.path.join(appdata, 'devin', 'cli', 'transcripts')]
    xdg_data_home = os.environ.get('XDG_DATA_HOME', '').strip()
    if xdg_data_home:
        return [os.path.join(xdg_data_home, 'devin', 'cli', 'transcripts')]
    return ['~/.local/share/devin/cli/transcripts']


# A root must name the directory that directly holds the agent's session files:
# the inventory counts every non-dotfile under it, so an agent data root
# (logs, caches, databases) inflates sessionCount.
DEFAULT_SESSION_ROOTS = {
    'pi': ['~/.pi/agent/sessions'],
    'codex': ['~/.codex/sessions'],
    'codex-ark': ['~/.codex-ark/sessions'],
    'trae': ['~/.trae/cli/sessions'],
    'agy': ['~/.gemini/antigravity-cli/brain'],
    'devin': _devin_session_roots(),
    'codebuddy': ['~/.codebuddy/projects'],
}
REPO_PATTERN = re.compile(r'^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$')
MAX_TEXT_CHARS = 4000
MAX_COST_MINUTES = 100000
MAX_RECENT_RUNS = 20
MAX_SESSION_FILES = 5000
REVIEWER_ADAPTER = Path(__file__).resolve().with_name('auto_evolve_reviewer_adapter.py')
GOAL_JUDGE_ADAPTER = Path(__file__).resolve().with_name('auto_evolve_goal_judge.py')
EFFICIENCY_JUDGE_ADAPTER = Path(__file__).resolve().with_name(
    'auto_evolve_efficiency_judge.py')


class LiveConfigError(Exception):
    """A stable refusal code plus an optional detail."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise LiveConfigError(code, detail)


def now_ms():
    return int(datetime.now(timezone.utc).timestamp() * 1000)


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _deep_copy(value):
    return copy.deepcopy(value)


def deep_merge(base, patch):
    """Merge known/unknown keys; patch lists replace, nested dicts merge."""
    if isinstance(base, dict) and isinstance(patch, dict):
        merged = _deep_copy(base)
        for key, value in patch.items():
            if key in merged and isinstance(merged[key], dict) and isinstance(value, dict):
                merged[key] = deep_merge(merged[key], value)
            else:
                merged[key] = _deep_copy(value)
        return merged
    return _deep_copy(patch)


def default_live():
    return {
        'schemaVersion': LIVE_SCHEMA_VERSION,
        'paused': False,
        'authorization': {
            'repo': '',
            'enabled': False,
            'paused': False,
            'authorizedAt': None,
            'expiresAt': None,
            'dailyCap': 2,
            'kinds': {'failure': True, 'efficiency': True,
                      'scheduler_fault': False},
        },
        'github': {'repo': ''},
        'reviewer': {
            'agent': 'codex',
            'model': None,
            'reasoningEffort': 'high',
            'timeoutSeconds': 300,
            'rounds': 2,
            'maxRevisions': 2,
        },
        # Optional: an explicit configured dict when the operator enables the
        # relevance judge; None keeps collect_snapshot on the zero-call baseline.
        'goals': {'judge': None},
        # Optional (issue #638): absent means the deterministic task-efficiency
        # pre-filter does not run at all and the report section says so.
        'efficiencyMining': None,
        'efficiency': {
            'policy': {
                'version': '1',
                'period': '7d',
                'primaryMetric': 'time',
                'unit': 'minutes',
                'floor': 30,
                'conversion': None,
            },
            'newCosts': {
                'development': {'value': 30, 'unit': 'minutes', 'basis': 'estimate'},
                'analysis': {'value': 5, 'unit': 'minutes', 'basis': 'estimate'},
                'review': {'value': 10, 'unit': 'minutes', 'basis': 'estimate'},
                'maintenance': {'value': 5, 'unit': 'minutes', 'basis': 'estimate'},
            },
            'qualityRisk': {
                'verificationPlan': [],
                'checks': {
                    'acceptanceCriteria': True,
                    'relatedRegression': True,
                    'noQualityDecline': True,
                },
            },
        },
        'triage': {
            'labels': list(AUTO_LABELS),
            'requireTriaged': True,
        },
        'sources': {
            'sessionRoots': {agent: [] for agent in SESSION_AGENTS},
            'discoverSessions': True,
            'sessionScope': 'repository',
            'allowedRepos': [],
        },
    }


def reviewer_command(reviewer):
    """Trusted reviewer command target; argv array, never taken from input."""
    executable = sys.executable or 'python3'
    command = [
        executable, '-B', str(REVIEWER_ADAPTER),
        '--agent', reviewer['agent'],
        '--reasoning-effort', reviewer['reasoningEffort'],
        '--timeout-seconds', str(reviewer['timeoutSeconds']),
        '--rounds', '2',
        '--max-revisions', str(reviewer['maxRevisions']),
    ]
    if reviewer.get('model'):
        command.extend(['--model', reviewer['model']])
    return command


def efficiency_judge_command(judge):
    """Trusted efficiency-mining judge command; never taken from input.

    Same shape as :func:`goal_judge_command`: metadata-only template, with the
    collector appending ``--live`` only when it actually invokes the adapter.
    """
    executable = sys.executable or 'python3'
    command = [
        executable, '-B', str(EFFICIENCY_JUDGE_ADAPTER),
        'mine',
        '--agent', judge['agent'],
        '--reasoning-effort', judge['reasoningEffort'],
        '--timeout-seconds', str(judge['timeoutSeconds']),
    ]
    if judge.get('model'):
        command.extend(['--model', judge['model']])
    return command


def goal_judge_command(judge):
    """Trusted goal relevance judge command; never taken from input.

    Mirror of ``reviewer_command`` for the ``goals.judge`` section. The
    collector appends ``--live`` only when invoking the trusted adapter;
    storing the metadata-only template keeps the config side-effect free.
    """
    executable = sys.executable or 'python3'
    command = [
        executable, '-B', str(GOAL_JUDGE_ADAPTER),
        'relevance',
        '--agent', judge['agent'],
        '--reasoning-effort', judge['reasoningEffort'],
        '--timeout-seconds', str(judge['timeoutSeconds']),
    ]
    if judge.get('model'):
        command.extend(['--model', judge['model']])
    return command


def _section(raw, key, strict):
    value = raw.get(key)
    if value is None:
        return {}
    if not isinstance(value, dict):
        if strict:
            raise LiveConfigError('live_%s_invalid' % key)
        return {}
    return value


def _bool(value, fallback, strict, code):
    if value is None:
        return fallback
    if isinstance(value, bool):
        return value
    if strict:
        raise LiveConfigError(code)
    return fallback


def _int_in_range(value, fallback, low, high, strict, code):
    if value is None:
        return fallback
    if type(value) is int and low <= value <= high:
        return value
    if strict:
        raise LiveConfigError(code)
    return fallback


def _string(value, fallback, strict, code, *, allow_empty=True):
    if value is None:
        return fallback
    if isinstance(value, str):
        trimmed = value.strip()
        if allow_empty or trimmed:
            return trimmed
        if strict:
            raise LiveConfigError(code)
        return fallback
    if strict:
        raise LiveConfigError(code)
    return fallback


def _number(value, fallback, strict, code, *, positive=False):
    if value is None:
        return fallback
    if _is_number(value) and math.isfinite(value):
        if positive and value <= 0:
            if strict:
                raise LiveConfigError(code)
            return fallback
        return value
    if strict:
        raise LiveConfigError(code)
    return fallback


def _string_list(value, strict, code, *, max_items=200):
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > max_items or any(
            not isinstance(item, str) for item in value):
        if strict:
            raise LiveConfigError(code)
        return []
    seen = []
    for item in value:
        trimmed = item.strip()
        if trimmed and trimmed not in seen:
            seen.append(trimmed)
    return seen


def _normalize_session_roots(raw, strict):
    roots = raw.get('sessionRoots')
    normalized = {agent: [] for agent in SESSION_AGENTS}
    if roots is None:
        return normalized
    if not isinstance(roots, dict):
        if strict:
            raise LiveConfigError('live_sources_invalid')
        return normalized
    for agent, dirs in roots.items():
        if not isinstance(agent, str) or not agent.strip():
            if strict:
                raise LiveConfigError('live_sources_agent_invalid')
            continue
        if isinstance(dirs, str):
            if strict:
                raise LiveConfigError('live_session_roots_must_be_list', agent)
            dirs = [dirs]
        if not isinstance(dirs, list) or any(
            not isinstance(entry, str) or not entry.strip() for entry in dirs
        ):
            if strict:
                raise LiveConfigError('live_session_roots_invalid', agent)
            continue
        seen = []
        for entry in dirs:
            trimmed = entry.strip()
            if trimmed and trimmed not in seen:
                seen.append(trimmed)
        normalized[agent.strip()] = seen
    return normalized


def _normalize_new_costs(efficiency_raw, unit, strict):
    defaults = default_live()['efficiency']['newCosts']
    raw = efficiency_raw.get('newCosts')
    legacy = efficiency_raw.get('costEstimates') if raw is None else None
    if raw is not None and not isinstance(raw, dict):
        if strict:
            raise LiveConfigError('live_new_costs_invalid')
        raw = {}
    if raw is None and legacy is not None and not isinstance(legacy, dict):
        if strict:
            raise LiveConfigError('live_cost_estimates_invalid')
        legacy = {}
    costs = _deep_copy(raw) if isinstance(raw, dict) else {}
    source = raw if isinstance(raw, dict) else (legacy if isinstance(legacy, dict) else None)
    for kind in COST_KINDS:
        if source is None:
            costs[kind] = _deep_copy(defaults[kind])
            continue
        entry = source.get(kind, defaults[kind] if raw is None else 'unknown')
        if entry is None or entry == '' or entry == 'unknown':
            costs[kind] = 'unknown'
            continue
        if isinstance(entry, dict):
            value = entry.get('value')
            if not _is_number(value) or not math.isfinite(value) or value <= 0:
                if strict:
                    raise LiveConfigError('live_cost_estimate_invalid', kind)
                costs[kind] = _deep_copy(defaults[kind])
                continue
            entry_unit = entry.get('unit', unit)
            if entry_unit != unit:
                if strict:
                    raise LiveConfigError('live_cost_estimate_unit_mismatch', kind)
                costs[kind] = 'unknown'
                continue
            costs[kind] = {'value': value, 'unit': unit, 'basis': 'estimate'}
            continue
        if _is_number(entry) and math.isfinite(entry) and entry > 0 and raw is None:
            costs[kind] = {'value': entry, 'unit': unit, 'basis': 'estimate'}
            continue
        if strict:
            raise LiveConfigError('live_cost_estimate_invalid', kind)
        costs[kind] = _deep_copy(defaults[kind])
    return costs


def _normalize_quality_risk(efficiency_raw, legacy_quality, strict):
    raw = efficiency_raw.get('qualityRisk')
    if raw is None and isinstance(legacy_quality, dict):
        raw = legacy_quality
    if raw is not None and not isinstance(raw, dict):
        if strict:
            raise LiveConfigError('live_quality_risk_invalid')
        raw = {}
    raw = raw or {}
    qr = _deep_copy(raw)
    checks_raw = raw.get('checks')
    if checks_raw is not None and not isinstance(checks_raw, dict):
        if strict:
            raise LiveConfigError('live_quality_checks_invalid')
        checks_raw = {}
    checks_raw = checks_raw or {}
    checks = _deep_copy(checks_raw)
    for key in ('acceptanceCriteria', 'relatedRegression', 'noQualityDecline'):
        checks[key] = _bool(checks_raw.get(key), True, strict, 'live_quality_check_invalid')
    plan_raw = raw.get('verificationPlan', '')
    if isinstance(plan_raw, str):
        plan = [line.strip() for line in plan_raw.splitlines() if line.strip()]
    elif isinstance(plan_raw, list):
        if any(not isinstance(item, str) for item in plan_raw):
            if strict:
                raise LiveConfigError('live_verification_plan_invalid')
            plan = []
        else:
            plan = []
            for item in plan_raw:
                trimmed = item.strip()
                if not trimmed:
                    if strict:
                        raise LiveConfigError('live_verification_plan_invalid')
                    continue
                plan.append(trimmed)
    elif plan_raw is None:
        plan = []
    else:
        if strict:
            raise LiveConfigError('live_verification_plan_invalid')
        plan = []
    if len('\n'.join(plan)) > MAX_TEXT_CHARS:
        if strict:
            raise LiveConfigError('live_verification_plan_invalid')
        plan = plan[:20]
    qr['verificationPlan'] = plan
    qr['checks'] = checks
    return qr


def _period_days(period):
    """efficiency.policy.period -> days, mirroring the live runner's parse."""
    days = {'daily': 1, 'weekly': 7}.get(period)
    if days is None and isinstance(period, str) \
            and re.fullmatch(r'[1-9][0-9]{0,3}d', period):
        days = int(period[:-1])
    return days


def normalize_live(raw, *, strict=False):
    """Return the canonical `live` shape with defaults filled, preserving unknowns."""
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        if strict:
            raise LiveConfigError('live_node_invalid')
        raw = {}
    live = _deep_copy(raw)
    defaults = default_live()

    live['schemaVersion'] = defaults['schemaVersion']
    legacy_publish = raw.get('publish') if isinstance(raw.get('publish'), dict) else {}
    legacy_repo = _string(raw.get('repo'), '', strict, 'live_repo_invalid')

    authorization_raw = raw.get('authorization')
    if authorization_raw is None and legacy_publish:
        authorization_raw = {**legacy_publish, 'repo': legacy_publish.get('repo', '')}
    if authorization_raw is not None and not isinstance(authorization_raw, dict):
        if strict:
            raise LiveConfigError('live_authorization_invalid')
        authorization_raw = {}
    authorization_raw = authorization_raw or {}
    authorization = _deep_copy(authorization_raw)
    authorization.update({
        'enabled': _bool(authorization_raw.get('enabled'), False, strict,
                         'live_publish_enabled_invalid'),
        'paused': _bool(authorization_raw.get('paused'), False, strict,
                        'live_publish_paused_invalid'),
        'dailyCap': _int_in_range(authorization_raw.get('dailyCap'), 2, 0, 1000, strict,
                                  'live_daily_cap_invalid'),
    })
    for stamp in ('authorizedAt', 'expiresAt'):
        value = authorization_raw.get(stamp)
        if value is None or (_is_number(value) and value >= 0):
            authorization[stamp] = int(value) if _is_number(value) else None
        elif strict:
            raise LiveConfigError('live_publish_timestamp_invalid', stamp)
        else:
            authorization[stamp] = None
    kinds_raw = authorization_raw.get('kinds')
    if kinds_raw is not None and not isinstance(kinds_raw, dict):
        if strict:
            raise LiveConfigError('live_publish_kinds_invalid')
        kinds_raw = {}
    kinds = _deep_copy(kinds_raw or {})
    for kind in KINDS:
        kinds[kind] = _bool((kinds_raw or {}).get(kind),
                            KIND_DEFAULTS.get(kind, False), strict,
                            'live_publish_kind_invalid')
    authorization['kinds'] = kinds

    # Paused: top-level live.paused is canonical and mirrors authorization.paused.
    if 'paused' in raw:
        paused = _bool(raw.get('paused'), False, strict, 'live_paused_invalid')
    elif 'paused' in authorization_raw:
        paused = _bool(authorization_raw.get('paused'), False, strict,
                       'live_publish_paused_invalid')
    else:
        paused = False
    live['paused'] = paused
    authorization['paused'] = paused

    github_raw = _section(raw, 'github', strict)
    github = _deep_copy(github_raw)

    sources_raw = _section(raw, 'sources', strict)
    discovered_roots = _normalize_session_roots(sources_raw, strict)
    allowed_repos = _string_list(sources_raw.get('allowedRepos'), strict,
                                 'live_allowed_repos_invalid')
    github_repo = _string(github_raw.get('repo'), '', strict, 'live_github_repo_invalid')
    auth_repo = _string(authorization_raw.get('repo'), '', strict,
                        'live_authorization_repo_invalid')
    repo = (auth_repo or github_repo or (allowed_repos[0] if allowed_repos else '')
            or legacy_repo)
    if repo and repo not in allowed_repos:
        allowed_repos = [repo] + [item for item in allowed_repos if item != repo]
    if not repo and allowed_repos:
        repo = allowed_repos[0]
    authorization['repo'] = repo
    github['repo'] = repo
    live['authorization'] = authorization
    live['github'] = github

    reviewer_raw = _section(raw, 'reviewer', strict)
    reviewer = _deep_copy(reviewer_raw)
    agent = _string(reviewer_raw.get('agent'), 'codex', strict,
                    'live_reviewer_agent_invalid', allow_empty=False)
    model_raw = reviewer_raw.get('model')
    if model_raw is None:
        model = None
    elif isinstance(model_raw, str):
        model = model_raw.strip() or None
    elif strict:
        raise LiveConfigError('live_reviewer_model_invalid')
    else:
        model = None
    effort = reviewer_raw.get('reasoningEffort', 'high')
    if effort is None:
        effort = 'high'
    if effort not in REASONING_EFFORTS:
        if strict:
            raise LiveConfigError('live_reviewer_reasoning_invalid', effort)
        effort = 'high'
    reviewer.update({
        'agent': agent,
        'model': model,
        'reasoningEffort': effort,
        'timeoutSeconds': _int_in_range(reviewer_raw.get('timeoutSeconds'), 300, 1,
                                        3600, strict, 'live_reviewer_timeout_invalid'),
        # Fixed two-round review, bounded revisions; never operator-widened.
        'rounds': 2,
        'maxRevisions': _int_in_range(reviewer_raw.get('maxRevisions'), 2, 0, 2,
                                      strict, 'live_reviewer_revisions_invalid'),
    })
    # Trusted adapter command is always regenerated server-side.
    reviewer['command'] = reviewer_command(reviewer)
    live['reviewer'] = reviewer

    goals_raw = _section(raw, 'goals', strict)
    goals = _deep_copy(goals_raw)
    judge_raw = goals_raw.get('judge')
    if judge_raw is None:
        goals['judge'] = None
    elif not isinstance(judge_raw, dict):
        if strict:
            raise LiveConfigError('live_goals_judge_invalid')
        goals['judge'] = None
    else:
        judge = _deep_copy(judge_raw)
        agent = _string(judge_raw.get('agent'), 'codex', strict,
                        'live_goals_judge_agent_invalid', allow_empty=False)
        model_raw = judge_raw.get('model')
        if model_raw is None:
            model = None
        elif isinstance(model_raw, str):
            model = model_raw.strip() or None
        elif strict:
            raise LiveConfigError('live_goals_judge_model_invalid')
        else:
            model = None
        effort = judge_raw.get('reasoningEffort', 'low')
        if effort is None:
            effort = 'low'
        if effort not in REASONING_EFFORTS:
            if strict:
                raise LiveConfigError('live_goals_judge_reasoning_invalid', effort)
            effort = 'low'
        timeout_raw = judge_raw.get('timeoutSeconds')
        if timeout_raw is None:
            timeout_raw = judge_raw.get('perIssueTimeoutSeconds')
        max_issues_raw = judge_raw.get('maxIssues')
        if max_issues_raw is None:
            for alias in ('maxIssuesPerCollect', 'maxIssuesPerRound', 'maxPerRound'):
                if judge_raw.get(alias) is not None:
                    max_issues_raw = judge_raw.get(alias)
                    break
        budget_raw = judge_raw.get('totalBudgetSeconds')
        if budget_raw is None:
            for alias in ('budgetSeconds', 'roundBudgetSeconds', 'totalBudget',
                          'timeBudgetSeconds'):
                if judge_raw.get(alias) is not None:
                    budget_raw = judge_raw.get(alias)
                    break
        judge.update({
            'agent': agent,
            'model': model,
            'reasoningEffort': effort,
            'timeoutSeconds': _int_in_range(
                timeout_raw, 60, 1, 3600, strict,
                'live_goals_judge_timeout_invalid'),
            'maxIssues': _int_in_range(
                max_issues_raw, 20, 1, 200, strict,
                'live_goals_judge_max_issues_invalid'),
            'totalBudgetSeconds': _int_in_range(
                budget_raw, 180, 1, 3600, strict,
                'live_goals_judge_budget_invalid'),
        })
        judge['command'] = goal_judge_command(judge)
        goals['judge'] = judge
    live['goals'] = goals

    efficiency_raw = _section(raw, 'efficiency', strict)
    policy_raw = efficiency_raw.get('policy')
    if policy_raw is not None and not isinstance(policy_raw, dict):
        if strict:
            raise LiveConfigError('live_efficiency_policy_invalid')
        policy_raw = {}
    policy_raw = policy_raw or {}
    policy = _deep_copy(policy_raw)
    policy.update({
        'version': _string(policy_raw.get('version'), '1', strict,
                           'live_efficiency_version_invalid', allow_empty=False),
        'period': _string(policy_raw.get('period'), '7d', strict,
                          'live_efficiency_period_invalid', allow_empty=False),
        'primaryMetric': policy_raw.get('primaryMetric', 'time')
        if policy_raw.get('primaryMetric', 'time') in PRIMARY_METRICS else 'time',
        'unit': _string(policy_raw.get('unit'), 'minutes', strict,
                        'live_efficiency_unit_invalid', allow_empty=False),
        'floor': _number(policy_raw.get('floor'), 30, strict,
                         'live_efficiency_floor_invalid', positive=True),
    })
    metric_raw = policy_raw.get('primaryMetric', 'time')
    if metric_raw is None:
        metric_raw = 'time'
    if metric_raw not in PRIMARY_METRICS:
        if strict:
            raise LiveConfigError('live_efficiency_metric_invalid', metric_raw)
        metric_raw = 'time'
    policy['primaryMetric'] = metric_raw
    if 'conversion' not in policy:
        policy['conversion'] = None
    new_costs = _normalize_new_costs(efficiency_raw, policy['unit'], strict)
    quality_risk = _normalize_quality_risk(efficiency_raw, raw.get('quality'), strict)
    efficiency = _deep_copy(efficiency_raw)
    for legacy_key in ('costEstimates',):
        efficiency.pop(legacy_key, None)
    efficiency.update({
        'policy': policy,
        'newCosts': new_costs,
        'qualityRisk': quality_risk,
    })
    live['efficiency'] = efficiency

    # Optional stage-one/stage-two task-efficiency mining (#638). Absent or
    # explicitly disabled keeps the run byte-identical apart from the report
    # section; the judge sub-section is optional and defaults to briefs only.
    mining_raw = raw.get('efficiencyMining')
    if mining_raw is None or (isinstance(mining_raw, dict)
                              and mining_raw.get('enabled') is False):
        live['efficiencyMining'] = None
    elif not isinstance(mining_raw, dict):
        if strict:
            raise LiveConfigError('live_efficiency_mining_invalid')
        live['efficiencyMining'] = None
    else:
        mining = _deep_copy(mining_raw)
        mining.pop('enabled', None)
        mining.update({
            'thresholdMs': _int_in_range(
                mining_raw.get('thresholdMs'), 120000, 1, 86_400_000, strict,
                'live_efficiency_mining_threshold_invalid'),
            'topN': _int_in_range(
                mining_raw.get('topN'), 10, 1, 50, strict,
                'live_efficiency_mining_topn_invalid'),
            # Rolling window (#682): defaults to the efficiency policy period
            # so the daily pass only re-judges recently active tasks.
            'windowDays': _int_in_range(
                mining_raw.get('windowDays'),
                _period_days(policy.get('period')) or 7,
                1, 3660, strict,
                'live_efficiency_mining_window_invalid'),
        })
        judge_raw = mining_raw.get('judge')
        if judge_raw is None:
            mining['judge'] = None
        elif not isinstance(judge_raw, dict):
            if strict:
                raise LiveConfigError('live_efficiency_mining_judge_invalid')
            mining['judge'] = None
        else:
            judge = _deep_copy(judge_raw)
            agent = _string(judge_raw.get('agent'), 'codex', strict,
                            'live_efficiency_mining_judge_agent_invalid',
                            allow_empty=False)
            model_raw = judge_raw.get('model')
            if model_raw is None:
                model = None
            elif isinstance(model_raw, str):
                model = model_raw.strip() or None
            elif strict:
                raise LiveConfigError('live_efficiency_mining_judge_model_invalid')
            else:
                model = None
            effort = judge_raw.get('reasoningEffort', 'low')
            if effort is None:
                effort = 'low'
            if effort not in REASONING_EFFORTS:
                if strict:
                    raise LiveConfigError(
                        'live_efficiency_mining_judge_reasoning_invalid', effort)
                effort = 'low'
            judge.update({
                'agent': agent,
                'model': model,
                'reasoningEffort': effort,
                'timeoutSeconds': _int_in_range(
                    judge_raw.get('timeoutSeconds'), 120, 1, 3600, strict,
                    'live_efficiency_mining_judge_timeout_invalid'),
                'totalBudgetSeconds': _int_in_range(
                    judge_raw.get('totalBudgetSeconds'), 180, 1, 3600, strict,
                    'live_efficiency_mining_judge_budget_invalid'),
            })
            judge['command'] = efficiency_judge_command(judge)
            mining['judge'] = judge
        live['efficiencyMining'] = mining

    triage_raw = _section(raw, 'triage', strict)
    triage = _deep_copy(triage_raw)
    # Policy-fixed: every new issue is auto-discovered + needs-triage until a
    # human marks it triaged. These cannot be edited away.
    triage['labels'] = list(AUTO_LABELS)
    triage['requireTriaged'] = True
    live['triage'] = triage

    scope = sources_raw.get('sessionScope', 'repository')
    if scope not in SESSION_SCOPES:
        if strict:
            raise LiveConfigError('live_session_scope_invalid')
        scope = 'repository'
    sources = _deep_copy(sources_raw)
    sources.pop('discoveryScope', None)
    sources['sessionRoots'] = discovered_roots
    sources['discoverSessions'] = _bool(sources_raw.get('discoverSessions'), True, strict,
                                        'live_discover_sessions_invalid')
    sources['sessionScope'] = scope
    sources['allowedRepos'] = allowed_repos
    live['sources'] = sources

    # Legacy known keys are migrated above, not kept on disk.
    for legacy_key in ('publish', 'quality', 'repo'):
        live.pop(legacy_key, None)
    return live


# ---------------------------------------------------------------------------
# Host document persistence (atomic, read-back, privacy-preserving merge)
# ---------------------------------------------------------------------------

def load_document(path):
    path = Path(path)
    if not path.exists():
        return {}, False
    require(not path.is_symlink(), 'host_config_symlink_refused')
    try:
        raw_text = path.read_text(encoding='utf-8')
    except OSError as error:
        raise LiveConfigError('host_config_unreadable', str(error))
    try:
        document = json.loads(raw_text)
    except ValueError:
        raise LiveConfigError('host_config_invalid_json')
    require(isinstance(document, dict), 'host_config_not_object')
    return document, True


def canonical_document(document):
    return (json.dumps(document, ensure_ascii=False, sort_keys=True, indent=2) + '\n').encode('utf-8')


def write_document_atomic(path, document):
    path = Path(path)
    require(not path.is_symlink(), 'host_config_symlink_refused')
    directory = path.parent
    directory.mkdir(parents=True, exist_ok=True)
    payload = canonical_document(document)
    fd, temp_name = tempfile.mkstemp(prefix='.%s.' % path.name, dir=str(directory))
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'wb') as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_name, path)
        dir_fd = os.open(directory, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    except BaseException:
        try:
            os.unlink(temp_name)
        except OSError:
            pass
        raise
    # Read back and verify the exact bytes survived the replace.
    require(not path.is_symlink(), 'host_config_symlink_refused')
    with open(path, 'rb') as handle:
        readback = handle.read()
    require(len(readback) == len(payload) and readback == payload,
            'host_config_readback_mismatch')
    return json.loads(readback.decode('utf-8'))


def save_document(path, document):
    """Write then return the read-back document; validation happens before call."""
    return write_document_atomic(path, document)


# ---------------------------------------------------------------------------
# Authorization and policy boundary
# ---------------------------------------------------------------------------

def authorization_state(live, at):
    authorization = live['authorization']
    paused = bool(live.get('paused') or authorization.get('paused'))
    expires = authorization.get('expiresAt')
    if not authorization['enabled']:
        state = 'disabled'
    elif paused:
        state = 'paused'
    elif expires is None or expires <= at:
        state = 'expired'
    else:
        state = 'active'
    remaining_days = 0
    if expires is not None and expires > at:
        remaining_days = int(math.ceil((expires - at) / DAY_MS))
    return {'state': state, 'effective': state == 'active',
            'remainingDays': remaining_days, 'expiresAt': expires,
            'authorizedAt': authorization.get('authorizedAt')}


def publish_gate(live, kind, at):
    """Execution-side gate for one candidate kind; used by the live runner."""
    reasons = []
    authorization = live['authorization']
    paused = bool(live.get('paused') or authorization.get('paused'))
    if not authorization['enabled']:
        reasons.append('publish_disabled')
    if paused:
        reasons.append('publish_paused')
    expires = authorization.get('expiresAt')
    if authorization['enabled'] and (expires is None or expires <= at):
        reasons.append('authorization_expired')
    if not authorization['kinds'].get(kind, False):
        reasons.append('kind_disabled')
    repo = authorization.get('repo') or ''
    if not repo:
        reasons.append('repo_missing')
    elif not REPO_PATTERN.match(repo):
        reasons.append('repo_invalid')
    elif live['sources'].get('allowedRepos') and repo not in live['sources']['allowedRepos']:
        reasons.append('repo_not_allowed')
    if authorization['dailyCap'] <= 0:
        reasons.append('daily_cap_zero')
    return {'allowed': not reasons, 'reasons': reasons,
            'kind': kind, 'authorization': authorization_state(live, at)}


def live_authorization(live, at):
    """The runner-facing authorization dict accepted by issue_publish."""
    authorization = live['authorization']
    paused = bool(live.get('paused') or authorization.get('paused'))
    return {
        'repo': authorization.get('repo', ''),
        'enabled': authorization['enabled'],
        'expiresAt': authorization.get('expiresAt') or 0,
        'dailyCap': authorization['dailyCap'],
        'paused': paused,
        'kinds': dict(authorization['kinds']),
    }


def efficiency_policy(live):
    return _deep_copy(live['efficiency']['policy'])


def efficiency_new_costs(live):
    return _deep_copy(live['efficiency']['newCosts'])


def efficiency_quality_risk(live):
    return _deep_copy(live['efficiency']['qualityRisk'])


def gross_benefit_threshold(live):
    """Minimum gross benefit needed to meet the floor, or None if any cost unknown."""
    policy = live['efficiency']['policy']
    total = policy['floor']
    for kind in COST_KINDS:
        entry = live['efficiency']['newCosts'].get(kind)
        if not isinstance(entry, dict) or not _is_number(entry.get('value')):
            return None
        total += entry['value']
    return total


# ---------------------------------------------------------------------------
# Session sources (read-only inventory; paths stay host-local)
# ---------------------------------------------------------------------------

def _expand(path_value):
    return os.path.expanduser(path_value)


def _count_session_files(directories):
    seen = set()
    total = 0
    for directory in directories:
        root = os.path.realpath(_expand(directory))
        if root in seen or not os.path.isdir(root):
            continue
        seen.add(root)
        try:
            for _, _, files in os.walk(root):
                for name in files:
                    if name.startswith('.'):
                        continue
                    total += 1
                    if total >= MAX_SESSION_FILES:
                        return total
        except OSError:
            continue
    return total


def session_sources_status(live):
    sources = live['sources']
    roots = sources['sessionRoots']
    discover = sources.get('discoverSessions', True)
    agents = list(SESSION_AGENTS)
    for agent in roots:
        if agent not in agents:
            agents.append(agent)
    statuses = []
    for agent in agents:
        configured = list(roots.get(agent) or [])
        defaults = list(DEFAULT_SESSION_ROOTS.get(agent) or [])
        if not discover:
            effective = list(configured)
        else:
            effective = configured + [path for path in defaults if path not in configured]
        default_used = bool(defaults) and any(path in defaults for path in effective)
        roots_info = []
        missing = []
        for entry in effective:
            exists = os.path.isdir(_expand(entry))
            roots_info.append({'path': entry, 'exists': exists, 'default': entry in defaults})
            if not exists:
                missing.append(entry)
        readable = [entry for entry in effective if os.path.isdir(_expand(entry))]
        count = _count_session_files(readable) if readable else 0
        if not effective:
            state = 'unconfigured'
        elif not readable:
            state = 'missing'
        elif missing:
            state = 'partial'
        else:
            state = 'ok'
        statuses.append({
            'agent': agent, 'configured': configured, 'effective': effective,
            'defaultUsed': default_used, 'roots': roots_info, 'missing': missing,
            'sessionCount': count, 'status': state,
        })
    return statuses


# ---------------------------------------------------------------------------
# Registry usage + recent runs (read-only)
# ---------------------------------------------------------------------------

def _state_roots(state_dirs):
    roots = []
    for value in state_dirs or []:
        if not value:
            continue
        root = Path(os.path.expanduser(value)).resolve()
        if root not in roots:
            roots.append(root)
    return roots


def _day(at):
    return datetime.fromtimestamp(at / 1000, timezone.utc).strftime('%Y-%m-%d')


def read_daily_usage(state_dirs, at):
    day = _day(at)
    used = 0
    by_kind = {kind: 0 for kind in KINDS}
    for root in _state_roots(state_dirs):
        path = root / 'issue-registry' / 'state.sqlite3'
        if not path.is_file() or path.is_symlink():
            continue
        try:
            with closing(sqlite3.connect('file:%s?mode=ro' % path, uri=True)) as db:
                row = db.execute('SELECT count FROM daily WHERE day=?', (day,)).fetchone()
                used += int(row[0]) if row else 0
                rows = db.execute(
                    "SELECT kind, COUNT(*) FROM intents WHERE day=? AND status NOT IN "
                    "('rejected','failed','superseded') GROUP BY kind", (day,)).fetchall()
                for kind, count in rows:
                    if kind in by_kind:
                        by_kind[kind] += int(count)
        except sqlite3.Error:
            continue
    return {'day': day, 'used': used,
            **{kind: by_kind[kind] for kind in KINDS}}


def _open_receipt_unknown(state_dirs):
    """Current unresolved receipt_unknown intents across the run state dirs."""
    total = 0
    for root in _state_roots(state_dirs):
        path = root / 'issue-registry' / 'state.sqlite3'
        if not path.is_file() or path.is_symlink():
            continue
        try:
            with closing(sqlite3.connect('file:%s?mode=ro' % path, uri=True)) as db:
                row = db.execute(
                    "SELECT COUNT(*) FROM intents WHERE status='receipt_unknown'"
                ).fetchone()
                total += int(row[0]) if row else 0
        except sqlite3.Error:
            continue
    return total


def _timestamp(value):
    if _is_number(value):
        return int(value)
    if isinstance(value, str) and value.strip():
        try:
            text = value.strip().replace('Z', '+00:00')
            return int(datetime.fromisoformat(text).timestamp() * 1000)
        except ValueError:
            return None
    return None


def _is_runner_report(value):
    return (isinstance(value, dict)
            and isinstance(value.get('summary'), dict)
            and isinstance(value.get('groupsDetail'), list))


def _runner_agents(report):
    """Per-agent session counts only; hits are reported run-wide, not per agent."""
    summary = report.get('summary') or {}
    if summary.get('candidates') or summary.get('groups'):
        return []
    native = None
    for item in report.get('inputs') or []:
        if isinstance(item, dict) and item.get('kind') == 'nativeSessions':
            native = item
            break
    counters = {}
    if isinstance(native, dict):
        for key in ('agents', 'observationOnly', 'ledgerBound'):
            value = native.get(key)
            if isinstance(value, dict):
                counters[key] = value
    names = set(SESSION_AGENTS)
    for source in counters.values():
        names.update(source.keys())
    agents = []
    for agent in sorted(names):
        sessions = int((counters.get('agents') or {}).get(agent) or 0)
        observed = int((counters.get('observationOnly') or {}).get(agent) or 0)
        linked = int((counters.get('ledgerBound') or {}).get(agent) or 0)
        if sessions or observed or linked:
            agents.append({'agent': agent, 'sessions': sessions,
                           'observedOnly': observed, 'ledgerLinked': linked,
                           'hits': 0, 'refusals': [], 'status': 'no_hits'})
        else:
            agents.append({'agent': agent, 'status': 'no_input',
                           'note': 'no sessions discovered'})
    return agents


def _runner_report_record(report):
    """Map a #339 runner report onto the page's run-record contract."""
    summary = report.get('summary') or {}
    report_mode = report.get('mode')
    requested_execute = report.get('executeRequested') is True
    refusal_reasons = []
    failure_reason = None
    if report_mode == 'execute':
        mode, outcome = 'execute', 'ok'
    elif requested_execute:
        mode, outcome = 'execute', 'refused'
        refusal_reasons = [str(item) for item in (report.get('degradedReasons') or [])]
        failure_reason = 'gates_blocked' if refusal_reasons else 'execute_degraded'
    else:
        mode, outcome = 'dry-run', 'ok'
    issues = []
    seen = set()
    for item in report.get('publish') or []:
        if not isinstance(item, dict) or item.get('action') not in ('published', 'exists'):
            continue
        number = item.get('issueNumber')
        if not _is_number(number):
            continue
        number = int(number)
        if number in seen:
            continue
        seen.add(number)
        issues.append({'number': number, 'url': str(item.get('issueUrl') or '')})
    at = _timestamp(report.get('at')) or _timestamp(report.get('finishedAt')) or 0
    run_id = report.get('runId')
    if not isinstance(run_id, str) or not run_id:
        run_id = hashlib.sha256(json.dumps(
            [at, mode, outcome, report.get('inputDigest')], sort_keys=True
        ).encode()).hexdigest()[:16]
    return {
        'runId': run_id,
        'at': at,
        'mode': mode,
        'outcome': outcome,
        'targetRepo': str((report.get('authorization') or {}).get('repo') or ''),
        'canCreateIssues': mode == 'execute' and outcome == 'ok',
        'failureReason': failure_reason,
        'refusalReasons': refusal_reasons,
        'agents': _runner_agents(report),
        'pendingManual': int(summary.get('manualPending') or 0),
        'receiptUnknown': int(summary.get('receiptUnknown') or 0),
        'recovered': int(summary.get('reconciled') or 0),
        'issues': issues,
    }


def _coerce_run_record(produced, mode):
    if _is_runner_report(produced):
        return _runner_report_record(produced)
    return {**produced, 'mode': mode}


def _normalize_run_record(value):
    """Accept #339 runner records (latest.json / runs/*.json) and our own rows."""
    if not isinstance(value, dict):
        return None
    if isinstance(value.get('run'), dict):
        merged = {**value, **value['run']}
        value = merged
    if _is_runner_report(value):
        return _runner_report_record(value)
    at = _timestamp(value.get('at') or value.get('finishedAt')
                    or value.get('startedAt') or value.get('timestamp'))
    if at is None:
        return None
    mode = value.get('mode') if value.get('mode') in ('dry-run', 'execute') else 'dry-run'
    raw_outcome = value.get('outcome', value.get('status', 'ok'))
    outcome = raw_outcome if raw_outcome in ('ok', 'refused', 'failed') else (
        'ok' if raw_outcome in ('success', 'completed', 'passed') else 'failed')
    raw_agents = value.get('agents')
    agents = []
    if isinstance(raw_agents, list):
        for item in raw_agents:
            if not isinstance(item, dict) or not isinstance(item.get('agent'), str):
                continue
            status = item.get('status')
            if status not in ('hits', 'no_hits', 'no_input', 'insufficient_evidence', 'failed'):
                status = 'failed' if outcome == 'failed' else 'no_hits'
            agents.append({
                'agent': item['agent'],
                **{key: item[key] for key in ('sessions', 'observedOnly', 'ledgerLinked',
                                              'hits', 'refusals', 'note')
                   if key in item},
                'status': status,
            })
    issues = []
    raw_issues = value.get('issues') or value.get('newIssues') or []
    if isinstance(raw_issues, list):
        for item in raw_issues:
            if isinstance(item, dict) and _is_number(item.get('number')):
                issues.append({'number': int(item['number']),
                               'url': str(item.get('url') or '')})
            elif _is_number(item):
                issues.append({'number': int(item), 'url': ''})
    reasons = value.get('refusalReasons') or value.get('reasons') or []
    if not isinstance(reasons, list):
        reasons = [reasons] if isinstance(reasons, str) else []
    refusal_reasons = []
    for reason in reasons:
        if isinstance(reason, str) and reason:
            refusal_reasons.append(reason)
        elif isinstance(reason, dict):
            code = reason.get('code') or reason.get('reason')
            if isinstance(code, str):
                refusal_reasons.append(code)
    failure_reason = value.get('failureReason')
    if failure_reason is not None and not isinstance(failure_reason, str):
        failure_reason = str(failure_reason)
    run_id = value.get('runId') or value.get('id')
    if not isinstance(run_id, str) or not run_id:
        run_id = hashlib.sha256(json.dumps([at, mode, outcome], sort_keys=True).encode()
                                ).hexdigest()[:16]
    return {
        'runId': run_id,
        'at': at,
        'mode': mode,
        'outcome': outcome,
        'targetRepo': str(value.get('targetRepo') or value.get('repo') or ''),
        'canCreateIssues': bool(value.get('canCreateIssues')
                                if 'canCreateIssues' in value
                                else (mode == 'execute' and outcome == 'ok')),
        'failureReason': failure_reason,
        'refusalReasons': refusal_reasons,
        'agents': agents,
        'pendingManual': int(value.get('pendingManual') or 0),
        'receiptUnknown': int(value.get('receiptUnknown') or 0),
        'recovered': int(value.get('recovered') or 0),
        'issues': issues,
    }


def _read_json_file(path):
    if not path.is_file() or path.is_symlink():
        return None
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def read_recent_runs(state_dirs):
    runs = []
    for root in _state_roots(state_dirs):
        live_dir = root / 'live'
        if not live_dir.is_dir():
            continue
        # Our own append-only ledger.
        ledger = live_dir / 'runs.jsonl'
        if ledger.is_file() and not ledger.is_symlink():
            try:
                lines = ledger.read_text(encoding='utf-8').splitlines()
            except OSError:
                lines = []
            for line in lines[-200:]:
                if not line.strip():
                    continue
                try:
                    record = _normalize_run_record(json.loads(line))
                except ValueError:
                    continue
                if record:
                    runs.append(record)
        # #339 runner latest snapshot (object or list of rows).
        latest = _read_json_file(live_dir / 'latest.json')
        if isinstance(latest, list):
            for item in latest:
                record = _normalize_run_record(item)
                if record:
                    runs.append(record)
        elif isinstance(latest, dict):
            record = _normalize_run_record(latest)
            if record:
                runs.append(record)
        # #339 runner per-run artifacts.
        runs_dir = live_dir / 'runs'
        if runs_dir.is_dir() and not runs_dir.is_symlink():
            try:
                entries = sorted(runs_dir.iterdir(), key=lambda item: item.name)
            except OSError:
                entries = []
            for entry in entries[-200:]:
                if entry.suffix != '.json' or entry.is_symlink():
                    continue
                record = _normalize_run_record(_read_json_file(entry))
                if record:
                    runs.append(record)
    deduped = []
    seen = set()
    for record in sorted(runs, key=lambda item: item['at'], reverse=True):
        key = (record.get('runId'), record.get('at'), record.get('mode'),
               record.get('outcome'))
        if key in seen:
            continue
        seen.add(key)
        deduped.append(record)
        if len(deduped) >= MAX_RECENT_RUNS:
            break
    return deduped


def append_run_record(state_dirs, record):
    roots = _state_roots(state_dirs)
    if not roots:
        return False
    root = roots[0]
    directory = root / 'live'
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = directory / 'runs.jsonl'
    require(not path.is_symlink(), 'runs_ledger_symlink_refused')
    line = json.dumps(record, ensure_ascii=False, sort_keys=True) + '\n'
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        os.write(fd, line.encode('utf-8'))
        os.fsync(fd)
    finally:
        os.close(fd)
    # latest.json belongs to the runner. The page reads its compact rows
    # from runs.jsonl without replacing the full report used by CLI summary.
    return True


# ---------------------------------------------------------------------------
# Snapshot / validation / operations
# ---------------------------------------------------------------------------

def _resolve_meta_repo(host_doc, live):
    auth_repo = live['authorization'].get('repo')
    if auth_repo:
        return auth_repo
    identity = host_doc.get('providerIdentity')
    if isinstance(identity, dict):
        owner = identity.get('owner')
        repo_name = identity.get('repo')
        if isinstance(owner, str) and isinstance(repo_name, str):
            candidate = '%s/%s' % (owner.strip(), repo_name.strip())
            if REPO_PATTERN.match(candidate):
                return candidate
    project_id = host_doc.get('projectId')
    if isinstance(project_id, str):
        trimmed = project_id.strip()
        if trimmed.startswith('github:'):
            candidate = trimmed[len('github:'):].strip()
            if REPO_PATTERN.match(candidate):
                return candidate
    host_repo = host_doc.get('repo')
    if isinstance(host_repo, str):
        candidate = host_repo.strip()
        if REPO_PATTERN.match(candidate):
            return candidate
    return ''


def _snapshot(host_doc, exists, at, state_dirs):
    live = normalize_live(host_doc.get('live'))
    usage = read_daily_usage(state_dirs, at)
    usage['cap'] = live['authorization']['dailyCap']
    usage['remaining'] = max(0, usage['cap'] - usage['used'])
    runs = read_recent_runs(state_dirs)
    threshold = gross_benefit_threshold(live)
    repo = _resolve_meta_repo(host_doc, live)
    return {
        'configured': exists,
        'config': live,
        'meta': {
            'authorization': authorization_state(live, at),
            'usage': usage,
            'repo': repo,
            'sources': session_sources_status(live),
            'grossThreshold': threshold,
            'costsKnown': threshold is not None,
            'formula': 'net = verified savings in period - (development + analysis + review + maintenance)',
            'hostConfigName': 'auto-evolve-host.json',
        },
        'recent': {'runs': runs, 'latest': runs[0] if runs else None},
    }


def _default_github_probe(repo):
    if not repo:
        return {'ok': False, 'reason': 'repo_missing'}
    try:
        labels = subprocess.run(
            ['gh', 'label', 'list', '--repo', repo, '--json', 'name', '--limit', '200'],
            capture_output=True, text=True, timeout=8)
        if labels.returncode != 0:
            detail = (labels.stderr or labels.stdout or '').strip().splitlines()
            return {'ok': False, 'reason': 'gh_failed',
                    'detail': detail[0][:200] if detail else 'gh_failed'}
        try:
            parsed = json.loads(labels.stdout or '[]')
            names = {str(item.get('name')) for item in parsed if isinstance(item, dict)}
        except ValueError:
            return {'ok': False, 'reason': 'gh_invalid_output'}
        perms = subprocess.run(
            ['gh', 'api', 'repos/%s' % repo, '--jq', '.permissions.push'],
            capture_output=True, text=True, timeout=8)
        can_push = perms.returncode == 0 and perms.stdout.strip() == 'true'
        return {'ok': True, 'labels': sorted(names), 'canWrite': can_push}
    except FileNotFoundError:
        return {'ok': False, 'reason': 'gh_unavailable'}
    except subprocess.TimeoutExpired:
        return {'ok': False, 'reason': 'gh_timeout'}
    except OSError as error:
        return {'ok': False, 'reason': 'gh_unavailable', 'detail': str(error)[:200]}


def _state_dir_baseline(state_dirs):
    roots = _state_roots(state_dirs)
    if not roots:
        return {'ok': False, 'reason': 'state_dir_missing', 'tasks': 0}
    existing = [root for root in roots if root.is_dir()]
    if not existing:
        return {'ok': False, 'reason': 'state_dir_missing', 'tasks': 0}
    tasks = 0
    for root in existing:
        tasks_dir = root / 'ledger' / 'tasks'
        if not tasks_dir.is_dir():
            continue
        try:
            tasks += sum(1 for entry in tasks_dir.iterdir()
                         if entry.is_dir() and not entry.is_symlink())
        except OSError:
            continue
    return {'ok': True, 'reason': None, 'tasks': tasks}


def validate_live(host_doc, now, *, state_dirs=None, github_probe=None):
    """Read-only check list for the configuration page; never mutates."""
    checks = []
    blockers = []
    warnings = []
    live_error = None
    try:
        live = normalize_live(host_doc.get('live'), strict=True)
    except LiveConfigError as error:
        live_error = error
        live = normalize_live(host_doc.get('live'))

    def add(check_id, status, title, detail=''):
        check = {'id': check_id, 'status': status, 'title': title, 'detail': detail}
        checks.append(check)
        if status == 'blocked':
            blockers.append(check)
        elif status == 'warn':
            warnings.append(check)

    if live_error is not None:
        add('config', 'blocked', 'Configuration is invalid', str(live_error))
    elif not host_doc:
        add('config', 'warn', 'No live configuration saved yet',
            'Defaults are shown; saving creates the live node.')
    else:
        add('config', 'ok', 'Live configuration is valid')

    # Data sources / session roots
    sources = session_sources_status(live)
    readable = [s for s in sources if s['status'] in ('ok', 'partial')]
    missing = [s for s in sources if s['status'] == 'missing']
    if not readable:
        add('sources', 'blocked', 'No readable session roots',
            'Configure at least one existing session directory or enable default discovery.')
    else:
        detail = ', '.join('%s %d sessions' % (s['agent'], s['sessionCount']) for s in readable)
        if missing:
            detail += '; missing: ' + ', '.join(s['agent'] for s in missing)
        add('sources', 'ok', 'Session roots readable', detail)
    for source in missing:
        add('source:%s' % source['agent'], 'warn',
            '%s session directory missing' % source['agent'],
            'Not blocking; default discovery range is used when available.')

    # Ledger baseline
    baseline = _state_dir_baseline(state_dirs)
    if not baseline['ok']:
        add('baseline', 'blocked', 'Ledger baseline unavailable',
            'No configured state directory exists on this host.')
    elif baseline['tasks'] == 0:
        add('baseline', 'warn', 'Ledger baseline readable, no tasks yet',
            'Discovery will report no input until ledger tasks exist.')
    else:
        add('baseline', 'ok', 'Ledger baseline and redaction scan passed',
            '%d ledger task(s) readable.' % baseline['tasks'])

    # Reviewer availability / reasoning strength / trusted adapter command
    reviewer = live['reviewer']
    if reviewer['agent'] not in ('claude', 'codex', 'devin', 'trae', 'pi',
                                 'codex-ark', 'agy', 'antigravity', 'codebuddy'):
        add('reviewer', 'blocked', 'Reviewer agent unavailable',
            'Agent %s is not supported by the trusted reviewer adapter.' % reviewer['agent'])
    elif not REVIEWER_ADAPTER.is_file():
        add('reviewer', 'blocked', 'Trusted reviewer adapter missing', str(REVIEWER_ADAPTER.name))
    elif reviewer['command'] != reviewer_command(reviewer):
        add('reviewer', 'blocked', 'Reviewer command is not trusted adapter output',
            'Save the configuration again to regenerate the adapter command.')
    else:
        add('reviewer', 'ok', 'Reviewer available',
            '%s · reasoning %s · %ds' % (reviewer['agent'], reviewer['reasoningEffort'],
                                          reviewer['timeoutSeconds']))
    if reviewer['reasoningEffort'] not in REASONING_EFFORTS:
        add('reviewer_effort', 'blocked', 'Reviewer reasoning strength unavailable',
            str(reviewer['reasoningEffort']))

    judge = (live.get('goals') or {}).get('judge')
    if judge is not None:
        if judge['agent'] not in ('codex', 'agy', 'antigravity'):
            add('goals_judge', 'blocked', 'Goals judge agent unavailable',
                'Agent %s is not supported by the trusted goal judge adapter.' % judge['agent'])
        elif not GOAL_JUDGE_ADAPTER.is_file():
            add('goals_judge', 'blocked', 'Trusted goals judge adapter missing',
                str(GOAL_JUDGE_ADAPTER.name))
        elif judge['command'] != goal_judge_command(judge):
            add('goals_judge', 'blocked',
                'Goals judge command is not trusted adapter output',
                'Save the configuration again to regenerate the adapter command.')
        else:
            add('goals_judge', 'ok', 'Goals judge available',
                '%s · reasoning %s · %ds per issue · %ds round budget'
                % (judge['agent'], judge['reasoningEffort'], judge['timeoutSeconds'],
                   judge['totalBudgetSeconds']))

    mining_judge = ((live.get('efficiencyMining') or {}).get('judge'))
    if mining_judge is not None:
        if mining_judge['agent'] not in ('codex', 'agy', 'antigravity'):
            add('efficiency_mining_judge', 'blocked',
                'Efficiency mining judge agent unavailable',
                'Agent %s is not supported by the trusted efficiency judge adapter.'
                % mining_judge['agent'])
        elif not EFFICIENCY_JUDGE_ADAPTER.is_file():
            add('efficiency_mining_judge', 'blocked',
                'Trusted efficiency mining judge adapter missing',
                str(EFFICIENCY_JUDGE_ADAPTER.name))
        elif mining_judge['command'] != efficiency_judge_command(mining_judge):
            add('efficiency_mining_judge', 'blocked',
                'Efficiency mining judge command is not trusted adapter output',
                'Save the configuration again to regenerate the adapter command.')
        else:
            add('efficiency_mining_judge', 'ok', 'Efficiency mining judge available',
                '%s · reasoning %s · %ds per call · %ds round budget'
                % (mining_judge['agent'], mining_judge['reasoningEffort'],
                   mining_judge['timeoutSeconds'],
                   mining_judge['totalBudgetSeconds']))

    # Authorization / pause / expiry
    state = authorization_state(live, now)
    repo = live['authorization'].get('repo') or ''
    if state['state'] == 'active':
        add('authorization', 'ok', 'Publishing authorization valid and not expired',
            'Target %s · %d day(s) remaining.' % (repo, state['remainingDays']))
    elif state['state'] == 'disabled':
        add('authorization', 'blocked', 'Publishing authorization is off',
            'Enable auto-publish explicitly to grant 90 days on first use.')
    elif state['state'] == 'paused':
        add('authorization', 'blocked', 'Publishing is globally paused',
            'Resume publishing before creating any new issue.')
    else:
        add('authorization', 'blocked', 'Publishing authorization expired',
            'Renew explicitly; opening or saving the page never extends it.')

    if not repo:
        add('repo', 'blocked', 'Target repository is missing', 'Set one whitelisted owner/repo.')
    elif not REPO_PATTERN.match(repo):
        add('repo', 'blocked', 'Target repository is malformed', repo)
    elif repo not in live['sources'].get('allowedRepos', []):
        add('repo', 'blocked', 'Target repository is not in allowedRepos', repo)
    elif live['github'].get('repo') != repo:
        add('repo', 'blocked', 'GitHub repository differs from authorization repository', repo)
    else:
        add('repo', 'ok', 'Target repository', repo)

    disabled_kinds = [kind for kind in KINDS
                      if not live['authorization']['kinds'].get(kind, False)]
    if disabled_kinds:
        add('kinds', 'warn', 'Type switches', 'Disabled: ' + ', '.join(disabled_kinds))
    else:
        add('kinds', 'ok', 'Issue type switches enabled', 'Shared daily quota %d' %
            live['authorization']['dailyCap'])

    # Efficiency policy / costs
    threshold = gross_benefit_threshold(live)
    if threshold is None:
        unknown = [kind for kind in COST_KINDS
                   if not isinstance(live['efficiency']['newCosts'].get(kind), dict)]
        add('efficiency', 'blocked', 'Cost estimates unknown',
            'Unknown costs are never treated as zero: ' + ', '.join(unknown))
    else:
        policy = live['efficiency']['policy']
        add('efficiency', 'ok', 'Efficiency net-benefit policy',
            'Floor %s %s/week · required gross benefit >= %s %s' % (
                policy['floor'], policy['unit'], threshold, policy['unit']))

    # Quality plan / triage
    quality_risk = live['efficiency']['qualityRisk']
    if not all(quality_risk['checks'].get(key)
               for key in ('acceptanceCriteria', 'relatedRegression', 'noQualityDecline')):
        add('quality', 'blocked', 'Quality checks disabled',
            'Acceptance criteria, related regression and no quality decline are mandatory.')
    elif not quality_risk['verificationPlan']:
        add('quality', 'warn', 'Verification plan is empty',
            'Add a concrete verification plan so reviewers can verify the change.')
    else:
        add('quality', 'ok', 'Quality verification plan',
            '%d step(s) submitted with the draft' % len(quality_risk['verificationPlan']))
    labels = set(live['triage']['labels'])
    if labels != set(AUTO_LABELS) or not live['triage']['requireTriaged']:
        add('triage', 'blocked', 'Triage labels are fixed',
            'New issues must carry auto-discovered and needs-triage.')
    else:
        add('triage', 'ok', 'New issues require triage',
            'auto-discovered / needs-triage; scheduler excludes until triaged')

    # GitHub permissions + labels (read-only probe; injected in tests)
    probe = github_probe or _default_github_probe
    if repo and REPO_PATTERN.match(repo):
        try:
            result = probe(repo)
        except Exception as error:  # a probe failure is reported, never fatal
            result = {'ok': False, 'reason': 'probe_failed', 'detail': str(error)[:200]}
        if not result.get('ok'):
            add('github', 'blocked', 'GitHub permissions could not be verified',
                str(result.get('reason') or 'github_unavailable'))
        else:
            missing_labels = [label for label in AUTO_LABELS
                              if label not in set(result.get('labels') or [])]
            if missing_labels:
                add('github', 'blocked', 'GitHub labels missing',
                    ', '.join(missing_labels))
            elif result.get('canWrite') is False:
                add('github', 'blocked', 'GitHub write permission missing',
                    'The authenticated account cannot write issues to this repository.')
            else:
                add('github', 'ok', 'GitHub authorization and labels',
                    'auto-discovered / needs-triage exist')
    else:
        add('github', 'blocked', 'GitHub check skipped', 'Target repository missing')

    return {'ok': not blockers, 'checks': checks, 'blockers': blockers,
            'warnings': warnings, 'checkedAt': now}


def _validate_save(live):
    authorization = live['authorization']
    repo = authorization.get('repo') or ''
    if authorization['enabled']:
        require(bool(repo) and REPO_PATTERN.match(repo), 'repo_required_for_publish')
        require(authorization['dailyCap'] > 0, 'daily_cap_required_for_publish')
        require(repo in live['sources'].get('allowedRepos', []), 'repo_not_allowed')
        require(live['github'].get('repo') == repo, 'github_repo_mismatch')
    require(any(authorization['kinds'].get(kind, False) for kind in KINDS),
            'at_least_one_kind_enabled')
    return live


def save_live(host_doc, incoming_live, at):
    require(isinstance(incoming_live, dict), 'live_patch_invalid')
    existing_raw = host_doc.get('live') if isinstance(host_doc.get('live'), dict) else {}
    existing = normalize_live(existing_raw)
    merged_raw = deep_merge(existing_raw, incoming_live)
    # Pause: accept either top-level live.paused or authorization.paused from
    # the patch and keep both synchronized.
    incoming_auth = incoming_live.get('authorization')
    incoming_paused = None
    if 'paused' in incoming_live:
        incoming_paused = incoming_live.get('paused')
    elif isinstance(incoming_auth, dict) and 'paused' in incoming_auth:
        incoming_paused = incoming_auth.get('paused')
    # Server-owned authorization timestamps/grant: never accepted from a
    # generic save. Preserved from existing config unless first activation.
    authorization_raw = merged_raw.get('authorization')
    if isinstance(authorization_raw, dict):
        authorization_raw.pop('authorizedAt', None)
        authorization_raw.pop('expiresAt', None)
        if incoming_paused is not None:
            merged_raw['paused'] = incoming_paused
            authorization_raw['paused'] = incoming_paused
    candidate = normalize_live(merged_raw, strict=True)
    prev_enabled = existing['authorization']['enabled']
    next_enabled = candidate['authorization']['enabled']
    prev_authorized = existing['authorization'].get('authorizedAt')
    prev_expires = existing['authorization'].get('expiresAt')
    authorized_at = prev_authorized
    expires_at = prev_expires
    # P1: only the very first explicit activation grants 90 days. A prior
    # grant that is disabled/expired must be renewed explicitly.
    if (not prev_enabled and next_enabled
            and prev_authorized is None and prev_expires is None):
        authorized_at = at
        expires_at = at + DEFAULT_GRANT_DAYS * DAY_MS
    candidate['authorization']['authorizedAt'] = authorized_at
    candidate['authorization']['expiresAt'] = expires_at
    candidate['authorization']['paused'] = candidate['paused']
    _validate_save(candidate)
    document = _deep_copy(host_doc)
    document['live'] = candidate
    return document


def _merge_unknown_into(target, source):
    if not isinstance(target, dict) or not isinstance(source, dict):
        return
    for key, value in source.items():
        if key not in target:
            target[key] = _deep_copy(value)
        elif isinstance(target[key], dict) and isinstance(value, dict):
            _merge_unknown_into(target[key], value)


def reset_live(host_doc):
    existing_raw = host_doc.get('live') if isinstance(host_doc.get('live'), dict) else {}
    existing = normalize_live(existing_raw)
    document = _deep_copy(host_doc)
    reset = default_live()
    # Preserve unknown keys at every level inside the live node.
    for key, value in existing_raw.items():
        if key not in reset and key not in ('publish', 'quality', 'repo'):
            reset[key] = _deep_copy(value)
    reset_goals = existing_raw.get('goals')
    if isinstance(reset_goals, dict):
        for key, value in reset_goals.items():
            if key != 'judge':
                reset['goals'][key] = _deep_copy(value)
    for section in ('authorization', 'github', 'reviewer', 'efficiency', 'triage', 'sources'):
        raw_section = existing_raw.get(section)
        if isinstance(raw_section, dict):
            filtered = {key: value for key, value in raw_section.items()
                        if not (section == 'efficiency' and key == 'costEstimates')}
            _merge_unknown_into(reset[section], filtered)
    # Preserve local discovery directories/config and target repo whitelist.
    reset['sources']['sessionRoots'] = _deep_copy(existing['sources']['sessionRoots'])
    reset['sources']['allowedRepos'] = _deep_copy(existing['sources']['allowedRepos'])
    reset['github']['repo'] = existing['github'].get('repo', '')
    reset['authorization']['repo'] = existing['authorization'].get('repo', '')
    # Authorization cleared: enabled false, timestamps null, paused false.
    reset['authorization']['enabled'] = False
    reset['authorization']['authorizedAt'] = None
    reset['authorization']['expiresAt'] = None
    reset['authorization']['paused'] = False
    reset['paused'] = False
    # Preservation of nested unknown qualityRisk fields.
    existing_quality = existing['efficiency'].get('qualityRisk')
    if isinstance(existing_quality, dict):
        for key, value in existing_quality.items():
            if key not in ('verificationPlan', 'checks'):
                reset['efficiency']['qualityRisk'][key] = _deep_copy(value)
    document['live'] = normalize_live(reset, strict=True)
    return document


def renew_live(host_doc, at, days=DEFAULT_GRANT_DAYS):
    require(type(days) is int and 0 < days <= 365, 'renew_days_invalid')
    existing_raw = host_doc.get('live') if isinstance(host_doc.get('live'), dict) else {}
    live = normalize_live(existing_raw, strict=True)
    authorization = live['authorization']
    require(authorization.get('authorizedAt') is not None
            or authorization.get('expiresAt') is not None,
            'authorization_not_granted')
    base = max(at, authorization.get('expiresAt') or 0)
    authorization['expiresAt'] = base + days * DAY_MS
    if authorization.get('authorizedAt') is None:
        authorization['authorizedAt'] = at
    document = _deep_copy(host_doc)
    document['live'] = live
    return document


def set_paused(host_doc, paused):
    existing_raw = host_doc.get('live') if isinstance(host_doc.get('live'), dict) else {}
    live = normalize_live(existing_raw, strict=True)
    live['paused'] = bool(paused)
    live['authorization']['paused'] = bool(paused)
    document = _deep_copy(host_doc)
    document['live'] = live
    return document


def _record_run(state_dirs, live, record, at):
    stamp = int(record.get('at') or at)
    run_id = hashlib.sha256(json.dumps([stamp, live['authorization'].get('repo'),
                                         record.get('mode'), record.get('outcome')],
                                        sort_keys=True).encode()).hexdigest()[:16]
    full = {
        'runId': record.get('runId') or run_id,
        'at': stamp,
        'mode': record.get('mode', 'dry-run'),
        'outcome': record.get('outcome', 'ok'),
        'targetRepo': live['authorization'].get('repo') or '',
        'canCreateIssues': record.get('mode') == 'execute'
        and record.get('outcome') not in ('refused', 'failed'),
        'failureReason': record.get('failureReason'),
        'refusalReasons': list(record.get('refusalReasons') or []),
        'agents': list(record.get('agents') or []),
        'pendingManual': int(record.get('pendingManual') or 0),
        'receiptUnknown': int(record.get('receiptUnknown') or 0),
        'recovered': int(record.get('recovered') or 0),
        'issues': list(record.get('issues') or []),
    }
    try:
        append_run_record(state_dirs, full)
    except (OSError, LiveConfigError):
        pass
    return full


def _load_live_runner_module():
    """Prefer the #339 entry `auto_evolve_live.py`; no second runner name."""
    try:
        import auto_evolve_live as runner_module  # type: ignore
    except ImportError:
        return None
    return runner_module if callable(getattr(runner_module, 'run_once', None)) else None


def _default_live_runner(host_config_path, host_state_dir):
    """Default runner: the real #339 CLI entry, never a second code path.

    The page request only carries mode/at/state_dirs; the runner is invoked
    through ``auto_evolve_live.build_parser`` so host config, state dir and
    mode reach ``run_once(args)`` exactly as a manual CLI call would. Test
    doubles without ``build_parser`` keep the injected kwargs contract.
    """
    module = _load_live_runner_module()
    if module is None:
        return None
    run_once = module.run_once
    build_parser = getattr(module, 'build_parser', None)
    if not callable(build_parser):
        return lambda **kwargs: run_once(**kwargs)
    if not host_config_path:
        return None

    def invoke(*, live=None, mode='dry-run', at=None, state_dirs=None):
        argv = ['run', '--host-config', str(host_config_path)]
        state_dir = host_state_dir
        if not state_dir and state_dirs and len(state_dirs) == 1:
            state_dir = state_dirs[0]
        if state_dir:
            argv += ['--state-dir', str(state_dir)]
        argv.append('--execute' if mode == 'execute' else '--dry-run')
        if at is not None:
            argv += ['--at', str(int(at))]
        return run_once(build_parser().parse_args(argv))

    return invoke


def run_once(live, request, at, state_dirs, *, runner=None, github_probe=None,
             host_config_path=None, host_state_dir=None):
    mode = request.get('mode', 'dry-run')
    require(mode in ('dry-run', 'execute'), 'run_mode_invalid')
    if mode == 'execute':
        require(request.get('confirmed') is True, 'confirmation_required')
        validation = validate_live({'live': live}, at, state_dirs=state_dirs,
                                   github_probe=github_probe)
        if not validation['ok']:
            reasons = [check['id'] for check in validation['blockers']]
            record = _record_run(state_dirs, live, {
                'mode': mode, 'outcome': 'refused', 'refusalReasons': reasons,
                'failureReason': 'gates_blocked',
            }, at)
            return record
    if runner is None:
        runner = _default_live_runner(host_config_path, host_state_dir)
    if runner is None:
        return _record_run(state_dirs, live, {
            'mode': mode, 'outcome': 'failed', 'failureReason': 'live_runner_unavailable',
        }, at)
    try:
        produced = runner(live=live, mode=mode, at=at, state_dirs=list(state_dirs or []))
    except Exception as error:  # a runner failure is recorded, never fabricated
        return _record_run(state_dirs, live, {
            'mode': mode, 'outcome': 'failed',
            'failureReason': getattr(error, 'code', None) or str(error)[:200],
        }, at)
    if not isinstance(produced, dict):
        return _record_run(state_dirs, live, {
            'mode': mode, 'outcome': 'failed', 'failureReason': 'runner_malformed_output',
        }, at)
    record = _coerce_run_record(produced, mode)
    if _is_runner_report(produced):
        # The rail reports the registry's current unresolved count for this
        # run's own state dir, not other repos' state dirs or only this run's
        # new receipt_unknown actions.
        record['receiptUnknown'] = _open_receipt_unknown(
            [host_state_dir] if host_state_dir else state_dirs)
    return _record_run(state_dirs, live, record, at)


def _state_dirs_for(host_doc, state_dirs):
    if state_dirs:
        return list(state_dirs)
    for key in ('stateDir', 'stateDirs'):
        value = host_doc.get(key)
        if isinstance(value, str) and value.strip():
            return [value.strip()]
        if isinstance(value, list) and all(isinstance(item, str) and item.strip()
                                           for item in value):
            return [item.strip() for item in value]
    return []


def execute(host_config_path, request, *, state_dirs=None, at=None, github_probe=None,
            runner=None):
    require(isinstance(request, dict) and isinstance(request.get('action'), str),
            'invalid_request')
    at = now_ms() if at is None else int(at)
    action = request['action']
    path = Path(host_config_path)
    host_doc, exists = load_document(path)
    state_dirs = _state_dirs_for(host_doc, state_dirs)

    def persist(document):
        saved = save_document(path, document)
        return {'status': 'ok', 'snapshot': _snapshot(saved, True, at, state_dirs)}

    if action == 'snapshot':
        return {'status': 'ok', 'snapshot': _snapshot(host_doc, exists, at, state_dirs)}
    if action == 'export':
        return {'status': 'ok',
                'snapshot': _snapshot(host_doc, exists, at, state_dirs), 'readOnly': True}
    if action == 'save':
        document = save_live(host_doc, request.get('live'), at)
        return persist(document)
    if action == 'reset':
        return persist(reset_live(host_doc))
    if action == 'renew':
        return persist(renew_live(host_doc, at, request.get('days', DEFAULT_GRANT_DAYS)))
    if action == 'pause':
        return persist(set_paused(host_doc, True))
    if action == 'resume':
        return persist(set_paused(host_doc, False))
    if action == 'validate':
        return {
            'status': 'ok',
            'snapshot': _snapshot(host_doc, exists, at, state_dirs),
            'validation': validate_live(host_doc if exists else {}, at,
                                        state_dirs=state_dirs, github_probe=github_probe),
        }
    if action == 'run':
        host_state = host_doc.get('stateDir')
        host_state_dir = host_state.strip() if isinstance(host_state, str) and host_state.strip() else None
        if host_state_dir:
            state_dirs = [host_state_dir] + [item for item in state_dirs if item != host_state_dir]
        live = normalize_live(host_doc.get('live'), strict=True)
        record = run_once(live, request, at, state_dirs, runner=runner,
                          github_probe=github_probe, host_config_path=str(path),
                          host_state_dir=host_state_dir)
        host_doc, exists = load_document(path)
        return {'status': 'ok', 'run': record,
                'snapshot': _snapshot(host_doc, exists, at, state_dirs)}
    raise LiveConfigError('unknown_action', action)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host-config', required=True)
    parser.add_argument('--state-dir', action='append', default=[])
    parser.add_argument('--request', required=True)
    args = parser.parse_args(argv)
    try:
        request = json.loads(args.request)
        result = execute(args.host_config, request, state_dirs=args.state_dir)
        print(json.dumps(result, ensure_ascii=False))
    except (ValueError, LiveConfigError, OSError) as error:
        print(getattr(error, 'code', None) or str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
