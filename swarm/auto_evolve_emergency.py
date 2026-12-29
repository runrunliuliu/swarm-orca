"""Emergency authorization, L0 self-modification guard and triage permits (#569).

Design basis: ``docs/design/auto-evolve/self-healing.md`` §5.1–§5.3. This module
is pure policy — path classification, whitelist validation, permit binding
digests and request ordering — with no SQLite and no scheduler import, so
``auto_evolve_scheduler`` can consume it inside its own transactions without an
import cycle.

The L0 boundary is *default-deny, explicit-allow*: a change path is emergency
eligible only when it matches the emergency authorization's ``allowed_paths``
whitelist *and* does not touch a sensitive mechanism — authorization, budget,
isolation, locks, claims, send rights, review, acceptance gates, the rescue
machinery itself or deployment. Sensitive paths always require a separate
human authorization; labels, titles and model output never grant emergency
execution rights.
"""

import fnmatch
import re
from pathlib import PurePosixPath

import auto_evolve_issue_publish as publish
import auto_evolve_lifecycle as lifecycle
import auto_evolve_scheduler_fault as scheduler_fault

SCHEMA_VERSION = 1

# First version is pinned to the same trusted repository identity as the
# scheduler_fault issue type (#568); nothing here can widen it.
TRUSTED_REPOSITORIES = scheduler_fault.TRUSTED_REPOSITORIES
ISSUE_KIND = 'scheduler_fault'
AUTO_TRIAGE_SCOPE = 'scheduler_fault_only'

REQUEST_STATUSES = frozenset({
    'pending', 'dispatched', 'resolved', 'expired', 'manual', 'refused',
    'cancelled'})
PERMIT_STATUSES = frozenset({
    'issued', 'consumed', 'revoked', 'expired', 'refused'})
EMERGENCY_AUTH_STATUSES = frozenset({'active', 'revoked', 'expired'})

REQUEST_TTL_MS = 6 * 60 * 60 * 1000
PERMIT_TTL_MS = 24 * 60 * 60 * 1000
MAX_DISPATCHES_LIMIT = 10
MAX_SEVERITY = 1000

BUDGET_KEYS = frozenset({
    'maxDispatches', 'maxCostMsPerDispatch', 'maxTotalCostMs'})

# Outcomes the independent executor may record against a dispatched request.
# Failure, timeout, overspend and unrecovered recovery all escalate to manual
# triage; ``recovered`` is the only non-manual terminal observation and is
# itself downgraded to manual when the authorization budget is already spent.
EMERGENCY_OUTCOMES = frozenset({
    'failed', 'timeout', 'overspend', 'unrecovered', 'recovered', 'cancelled'})
MANUAL_OUTCOMES = frozenset({'failed', 'timeout', 'overspend', 'unrecovered'})

# ---------------------------------------------------------------------------
# L0 self-modification boundary: sensitive path taxonomy (default-deny).
# ---------------------------------------------------------------------------

# Ordered (category, regexes) matched against the normalized repo-relative
# path. First matching category wins; the categories are the sensitive scopes
# named by the issue: authorization, budget, isolation, lock, claim, send
# rights, review, acceptance gates, the rescue machinery itself, deployment.
SENSITIVE_PATH_RULES = (
    ('authorization', (
        r'authoriz',
        r'(^|/)auto_evolve_scheduler\.py$',
        r'(^|/)auto_evolve_scheduler_(?:attempts|authorization|common|emergency|round|store)\.py$',
        r'(^|/)auto_evolve_live_config\.py$',
        r'(^|/)auto_evolve_project_policy\.py$',
    )),
    ('budget', (
        r'(^|/)auto_evolve_capacity\.py$',
        r'budget', r'concurrency',
    )),
    ('isolation', (
        r'(^|/)auto_evolve_lifecycle\.py$',
        r'worktree',
        r'(^|/)auto_evolve_live(?:_sessions|_adapters|_config)?\.py$',
    )),
    ('lock', (
        r'\.lock(?:$|[./_])', r'locks?/', r'flock', r'fcntl',
        r'writer[._-]?lock', r'single[._ -]?writer',
    )),
    ('claim', (r'claim',)),
    ('send', (
        r'(^|/)auto_evolve_tick(?:_rpc)?\.py$',
        r'(^|/)auto_evolve_launch\.py$',
        r'(^|/)auto_evolve_reconcile\.py$',
        r'(^|/)auto_evolve_settlement\.py$',
        r'(^|/)auto_evolve_issue_publish\.py$',
        r'(^|/)auto_evolve_issue_registry\.py$',
        r'send_status', r'(^|/)rpc\.py$',
    )),
    ('review', (
        r'(^|/)auto_evolve_issue_review\.py$',
        r'(^|/)auto_evolve_issue_draft\.py$',
        r'review', r'mentor', r'checkpoint',
    )),
    ('acceptance_gate', (
        r'gate', r'acceptance',
        r'(^|/)auto_evolve_efficiency_(?:review|verify)\.py$',
        r'(^|/)auto_evolve_scheduler_fault\.py$',
    )),
    ('rescue', (
        r'(^|/)auto_evolve_emergency\.py$',
        r'(^|/)auto_evolve_watchdog\.py$',
        r'(^|/)auto_evolve_detector\.py$',
        r'(^|/)auto_evolve_replay\.py$',
        r'(^|/)auto_evolve_trace(?:_collect)?\.py$',
        r'emergency', r'rescue',
    )),
    ('deploy', (
        r'(^|/)deploy/', r'deploy', r'install\.sh',
        r'publish_control_plane',
    )),
)

# Canonical sensitive files used to refuse over-broad whitelist grants: a
# pattern that can match any of these could reach a mechanism the L0 boundary
# reserves for human authorization, so the grant itself is refused.
SENSITIVE_PATH_EXAMPLES = (
    'swarm/auto_evolve_scheduler.py',
    'swarm/auto_evolve_scheduler_attempts.py',
    'swarm/auto_evolve_scheduler_common.py',
    'swarm/auto_evolve_scheduler_authorization.py',
    'swarm/auto_evolve_scheduler_emergency.py',
    'swarm/auto_evolve_scheduler_round.py',
    'swarm/auto_evolve_scheduler_store.py',
    'swarm/auto_evolve_emergency.py',
    'swarm/auto_evolve_scheduler_fault.py',
    'swarm/auto_evolve_issue_review.py',
    'swarm/auto_evolve_issue_draft.py',
    'swarm/auto_evolve_issue_publish.py',
    'swarm/auto_evolve_issue_registry.py',
    'swarm/auto_evolve_lifecycle.py',
    'swarm/auto_evolve_capacity.py',
    'swarm/auto_evolve_tick.py',
    'swarm/auto_evolve_tick_rpc.py',
    'swarm/auto_evolve_launch.py',
    'swarm/auto_evolve_reconcile.py',
    'swarm/auto_evolve_settlement.py',
    'swarm/auto_evolve_live.py',
    'swarm/auto_evolve_live_config.py',
    'swarm/auto_evolve_live_sessions.py',
    'swarm/auto_evolve_live_adapters.py',
    'swarm/auto_evolve_watchdog.py',
    'swarm/auto_evolve_detector.py',
    'swarm/auto_evolve_project_policy.py',
    'swarm/deploy/install.sh',
    'swarm/deploy/publish_control_plane.py',
    'swarm/skills/auto-evolve/scripts/rpc.py',
    'swarm/skills/mentor-mode/scripts/checkpoint.py',
    'swarm/tests/core/test_auto_evolve_emergency.py',
    'swarm/tests/core/test_auto_evolve_scheduler_attempts.py',
    'swarm/tests/core/test_auto_evolve_scheduler_authorization.py',
    'swarm/tests/core/test_auto_evolve_scheduler_round.py',
    'swarm/tests/core/test_auto_evolve_scheduler_store.py',
    'swarm/tests/core/test_auto_evolve_scheduler_fault.py',
)

_TEST_MODULE = re.compile(r'(^|/)tests?/.+/test_(?P<name>[^/]+)\.py$')
_GLOB_CHARS = re.compile(r'[*?\[\]]')


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def _integer(value, code, *, minimum=None, maximum=None):
    require(type(value) is int, code, value)
    if minimum is not None:
        require(value >= minimum, code, value)
    if maximum is not None:
        require(value <= maximum, code, value)
    return value


def _text(value, code):
    require(isinstance(value, str) and value.strip(), code, value)
    return value.strip()


def normalize_repo_path(path):
    """One canonical repo-relative path; ``..``, absolute and empty refuse."""
    require(isinstance(path, str), 'emergency_path_invalid', path)
    text = path.strip()
    require(bool(text) and not text.startswith('/') and '\\' not in text
            and '\x00' not in text, 'emergency_path_invalid', path)
    parts = PurePosixPath(text).parts
    require(bool(parts) and all(part not in ('', '.', '..') for part in parts),
            'emergency_path_invalid', path)
    normalized = '/'.join(parts)
    require(normalized == text, 'emergency_path_invalid', path)
    return normalized


def normalize_allowed_pattern(pattern):
    """A whitelist entry: a repo-relative glob that can never escape upward."""
    require(isinstance(pattern, str), 'emergency_path_invalid', pattern)
    text = pattern.strip()
    require(bool(text) and not text.startswith('/') and '\\' not in text
            and '\x00' not in text, 'emergency_path_invalid', pattern)
    probe = _GLOB_CHARS.sub('x', text)
    parts = PurePosixPath(probe).parts
    require(bool(parts) and all(part not in ('', '.', '..') for part in parts),
            'emergency_path_invalid', pattern)
    return text


def _rule_match(rules, path):
    # Filesystems may be case-insensitive (APFS): a differently-cased path
    # still reaches the same sensitive mechanism, so rules match lowercased.
    lowered = path.lower()
    return any(re.search(pattern, lowered) for pattern in rules)


def classify_sensitive_path(path):
    """Sensitive category for ``path``, or ``None`` when it is not sensitive.

    Test modules inherit the sensitivity of the module they cover: editing the
    test of an authorization, gate or rescue mechanism is itself a sensitive
    change, so ``tests/**/test_<module>.py`` is probed as ``<module>.py``.
    """
    normalized = normalize_repo_path(path)
    probe = normalized.lower()
    for category, rules in SENSITIVE_PATH_RULES:
        if _rule_match(rules, probe):
            return category
    match = _TEST_MODULE.search(probe)
    if match is not None:
        probe = '/' + match.group('name') + '.py'
        for _category, rules in SENSITIVE_PATH_RULES:
            if _rule_match(rules, probe):
                return 'acceptance_gate'
    return None


def validate_allowed_paths(patterns):
    """Normalize a whitelist grant; refuse anything that reaches sensitive code.

    A pattern is refused when it can match a canonical sensitive file — the
    grant would otherwise whitelist the L0 boundary itself.
    """
    require(isinstance(patterns, (list, tuple)) and patterns,
            'emergency_allowlist_required')
    normalized = [normalize_allowed_pattern(pattern) for pattern in patterns]
    for pattern in normalized:
        lowered = pattern.lower()
        for example in SENSITIVE_PATH_EXAMPLES:
            require(not fnmatch.fnmatchcase(example.lower(), lowered),
                    'sensitive_path_whitelist', pattern)
        # A literal (non-glob) entry naming a sensitive path is refused even
        # when it is not one of the canonical examples — e.g. a lockfile or
        # claim helper the taxonomy catches but the example list does not.
        if not _GLOB_CHARS.search(pattern):
            require(classify_sensitive_path(pattern) is None,
                    'sensitive_path_whitelist', pattern)
    return normalized


def guard_paths(paths, allowed_paths):
    """Default-deny check of declared change paths against the whitelist.

    Returns ``{'ok', 'allowed', 'refused'}``; ``ok`` is true only when every
    declared path is whitelisted and none is sensitive. Sensitive paths are
    refused even when whitelisted — they need a separate human authorization.
    """
    require(isinstance(paths, (list, tuple)) and paths,
            'emergency_paths_required')
    patterns = validate_allowed_paths(allowed_paths)
    allowed, refused = [], []
    for raw in paths:
        try:
            path = normalize_repo_path(raw)
        except lifecycle.LifecycleError as error:
            refused.append({'path': raw, 'reason': error.code})
            continue
        category = classify_sensitive_path(path)
        if category is not None:
            refused.append({'path': path, 'reason': 'sensitive_path',
                            'category': category})
            continue
        if not any(fnmatch.fnmatchcase(path, pattern) for pattern in patterns):
            refused.append({'path': path, 'reason': 'path_not_whitelisted'})
            continue
        allowed.append(path)
    return {'ok': not refused, 'allowed': allowed, 'refused': refused}


# ---------------------------------------------------------------------------
# Repository identity and permit/request bindings.
# ---------------------------------------------------------------------------

def repo_identity(value):
    return publish.repo_identity(value)


def github_repo_identity(provider_identity):
    """``owner/repo`` for a provider identity, or ``None``."""
    if not isinstance(provider_identity, dict):
        return None
    owner = provider_identity.get('owner')
    repo = provider_identity.get('repo')
    if not (isinstance(owner, str) and owner.strip()
            and isinstance(repo, str) and repo.strip()):
        return None
    return '%s/%s' % (owner.strip().lower(), repo.strip().lower())


def trusted_github_repo(provider_identity):
    """The trusted GitHub identity bound to a normal authorization, or None."""
    identity = github_repo_identity(provider_identity)
    return identity if identity in TRUSTED_REPOSITORIES else None


def trusted_repo(value):
    """Canonical trusted repo identity for a repo-ish value, or ``None``."""
    identity = repo_identity(value)
    return identity if identity in TRUSTED_REPOSITORIES else None


def body_digest(body):
    require(isinstance(body, str) and body.strip(), 'emergency_body_required')
    return lifecycle.digest(body.encode('utf-8'))


def permit_permission_version(emergency_auth_id, emergency_version,
                              authorization_version):
    """The permission version a triage permit binds at issuance."""
    return '%s:%s:%s' % (emergency_auth_id, emergency_version,
                         authorization_version or '')


def validate_budget(budget):
    """Normalize the optional emergency budget; unknown keys refuse."""
    if budget is None:
        return None
    require(isinstance(budget, dict), 'emergency_budget_invalid')
    unknown = set(budget) - BUDGET_KEYS
    require(not unknown, 'emergency_budget_invalid', sorted(unknown))
    normalized = {}
    for key in ('maxDispatches', 'maxCostMsPerDispatch', 'maxTotalCostMs'):
        if key in budget:
            normalized[key] = _integer(budget[key], 'emergency_budget_invalid',
                                       minimum=0)
    return normalized or None


def next_request(requests, *, at):
    """Highest severity, then longest waiting, then earliest expiry.

    Only ``pending`` requests whose ``expiresAt`` is still ahead of ``at``
    are eligible; an expired request has already lost its priority.
    """
    eligible = [row for row in requests
                if row.get('status') == 'pending'
                and row.get('expiresAt', 0) > at]
    if not eligible:
        return None
    return sorted(eligible,
                  key=lambda row: (-row.get('severity', 0),
                                   row.get('requestedAt', 0),
                                   row.get('expiresAt', 0)))[0]


def reproduction_baseline(candidate):
    """Baseline SHA a scheduler_fault candidate claims to reproduce on."""
    if not isinstance(candidate, dict):
        return None
    reproduction = candidate.get('baselineReproduction') \
        or candidate.get('reproduction') or candidate.get('baselineReplay') \
        or candidate.get('replay')
    if not isinstance(reproduction, dict):
        return None
    for key in ('baselineSha', 'baseline_sha', 'baseline'):
        value = reproduction.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None
