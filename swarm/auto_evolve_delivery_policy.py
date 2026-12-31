"""Versioned Auto Evolve delivery policy and request contract (issue #696, AD1).

This module defines the contract only: the project-level `deliveryPolicy`
document and the delivery request a hand or background path must present. It
claims no delivery, starts no agent, pushes nothing and merges nothing; the
queue/claim and launch wiring belong to AD3/AD4.

The policy is read from the `deliveryPolicy` member of the project config
documents that already carry `projectPolicy`. A document without that member —
every configuration written before AD1 — stays manual: the default policy is
disabled, so `evaluate()` refuses with `delivery_disabled`. Neither a policy
nor a receipt can authorize a merge: only `allow.merge` in the policy is read
for authorization, and request/receipt fields are never consulted for it.
"""

import json
import os
import tempfile
from pathlib import Path

SCHEMA_VERSION = 1
STATE_POLICY_NAME = 'delivery-policy.json'
ALLOW_KEYS = ('commit', 'pushSource', 'createPr', 'merge', 'closeIssue', 'archiveAfter')
FORGEJO_KEYS = frozenset({'apiUrl', 'repository', 'bearerFile', 'timeoutSeconds'})
INTEGRATION_MODES = ('pr', 'local-merge', 'squash')
SOURCE_PROJECT = 'deliveryPolicy'
SOURCE_DEFAULT = 'default'
HEAD_HEX_LENGTHS = (40, 64)
_HEX = set('0123456789abcdef')


class DeliveryPolicyError(ValueError):
    """A policy or request document that cannot be used safely."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def _require(condition, code, detail=None):
    if not condition:
        raise DeliveryPolicyError(code, detail)


def _text(value, code, detail):
    _require(isinstance(value, str) and value.strip(), code, detail)
    return value.strip()


# ------------------------------------------------------------------ policy

def default_policy():
    """The backward-compatible policy: disabled, everything manual."""
    return {
        'schemaVersion': SCHEMA_VERSION,
        'revision': 0,
        'enabled': False,
        'agent': None,
        'model': None,
        'target': None,
        'integration': 'pr',
        'allow': {key: False for key in ALLOW_KEYS},
        'maxConcurrent': 1,
        'maxRetries': 2,
        'mergeTrain': None,
        'source': SOURCE_DEFAULT,
    }


def normalize_policy(value, source=SOURCE_PROJECT):
    """Validate and normalize a delivery policy; None means the manual default."""
    if value is None:
        return default_policy()
    _require(isinstance(value, dict), 'delivery_policy_invalid')
    version = value.get('schemaVersion')
    _require(type(version) is int and version == SCHEMA_VERSION,
             'delivery_policy_unknown_version', version)
    revision = value.get('revision', 0)
    _require(type(revision) is int and revision >= 0,
             'delivery_policy_invalid', 'revision')
    enabled = value.get('enabled', False)
    _require(isinstance(enabled, bool), 'delivery_policy_invalid', 'enabled')
    agent = value.get('agent')
    if agent is not None:
        agent = _text(agent, 'delivery_policy_invalid', 'agent')
    model = value.get('model')
    if model is not None:
        model = _text(model, 'delivery_policy_invalid', 'model')
        _require(agent is not None, 'delivery_policy_invalid', 'model without agent')
    target = value.get('target')
    if target is not None:
        _require(isinstance(target, dict), 'delivery_policy_invalid', 'target')
        target = {
            'repo': _text(target.get('repo'), 'delivery_policy_invalid', 'target.repo'),
            'remote': _text(target.get('remote'), 'delivery_policy_invalid', 'target.remote'),
            'branch': _text(target.get('branch'), 'delivery_policy_invalid', 'target.branch'),
        }
    integration = value.get('integration', 'pr')
    _require(integration in INTEGRATION_MODES, 'delivery_policy_invalid', 'integration')
    raw_allow = value.get('allow', {})
    _require(isinstance(raw_allow, dict), 'delivery_policy_invalid', 'allow')
    unknown = sorted(set(raw_allow) - set(ALLOW_KEYS))
    _require(not unknown, 'delivery_policy_invalid',
             'unknown allow key: ' + ','.join(unknown))
    allow = {}
    for key in ALLOW_KEYS:
        flag = raw_allow.get(key, False)
        _require(isinstance(flag, bool), 'delivery_policy_invalid', 'allow.' + key)
        allow[key] = flag
    max_concurrent = value.get('maxConcurrent', 1)
    _require(type(max_concurrent) is int and max_concurrent >= 1,
             'delivery_policy_invalid', 'maxConcurrent')
    max_retries = value.get('maxRetries', 2)
    _require(type(max_retries) is int and max_retries >= 0,
             'delivery_policy_invalid', 'maxRetries')
    resolved_source = value.get('source', source)
    _require(isinstance(resolved_source, str) and resolved_source.strip(),
             'delivery_policy_invalid', 'source')
    # Issue #703 (AD8): an optional Merge Train block hands the merge step to
    # the peer train. It is only coherent under `pr` integration with both the
    # merge and PR-creation grants — anything else would strand a request the
    # train can never publish or an agent that was never allowed to merge.
    merge_train = value.get('mergeTrain')
    if merge_train is not None:
        _require(isinstance(merge_train, dict),
                 'delivery_policy_invalid', 'mergeTrain')
        merge_train = {
            'plan': _text(merge_train.get('plan'),
                          'delivery_policy_invalid', 'mergeTrain.plan'),
            'stateDir': _text(merge_train.get('stateDir'),
                              'delivery_policy_invalid', 'mergeTrain.stateDir'),
        }
        for optional in ('bearerFile', 'scopePolicy'):
            member = value.get('mergeTrain', {}).get(optional)
            if member is not None:
                merge_train[optional] = _text(
                    member, 'delivery_policy_invalid',
                    'mergeTrain.' + optional)
        _require(integration == 'pr', 'delivery_policy_invalid',
                 'mergeTrain requires pr integration')
        _require(allow.get('merge') is True and allow.get('createPr') is True,
                 'delivery_policy_invalid',
                 'mergeTrain requires allow.merge and allow.createPr')
    # Issue #752: optional Forgejo/Gitea endpoint for deliveries whose task
    # providerIdentity is 'gitea'. Same credential boundary as the issue
    # source: ``bearerFile`` only, never a plaintext token; the key is carried
    # only when configured so existing policies keep their normalized shape.
    forgejo = None
    if value.get('forgejo') is not None:
        raw_forgejo = value['forgejo']
        _require(isinstance(raw_forgejo, dict), 'delivery_policy_invalid',
                 'forgejo')
        unknown = sorted(set(raw_forgejo) - set(FORGEJO_KEYS))
        _require(not unknown, 'delivery_policy_invalid',
                 'unknown forgejo key: ' + ','.join(unknown))
        forgejo = {key: _text(raw_forgejo.get(key), 'delivery_policy_invalid',
                              'forgejo.' + key)
                   for key in ('apiUrl', 'repository', 'bearerFile')}
        timeout = raw_forgejo.get('timeoutSeconds')
        if timeout is not None:
            _require(isinstance(timeout, (int, float))
                     and not isinstance(timeout, bool) and timeout > 0,
                     'delivery_policy_invalid', 'forgejo.timeoutSeconds')
            forgejo['timeoutSeconds'] = timeout
    normalized = {
        'schemaVersion': SCHEMA_VERSION,
        'revision': revision,
        'enabled': enabled,
        'agent': agent,
        'model': model,
        'target': target,
        'integration': integration,
        'allow': allow,
        'maxConcurrent': max_concurrent,
        'maxRetries': max_retries,
        'mergeTrain': merge_train,
        'source': resolved_source,
    }
    if forgejo is not None:
        normalized['forgejo'] = forgejo
    return normalized


def merge_train_block(policy):
    """The normalized ``mergeTrain`` block, or None when not configured."""
    block = (policy or {}).get('mergeTrain')
    return block if isinstance(block, dict) else None


def merge_train_staged(policy, request):
    """True when this request's merge is owned by the configured Merge Train.

    The enqueue, the launch instruction and the publish guard all read this
    one predicate so they can never disagree about which deliveries stage.
    """
    if merge_train_block(policy) is None:
        return False
    if (policy or {}).get('integration') != 'pr':
        return False
    allow = (policy or {}).get('allow') or {}
    if not (allow.get('merge') is True and allow.get('createPr') is True):
        return False
    actions = (request or {}).get('actions')
    return isinstance(actions, list) and 'merge' in actions


def from_document(document):
    """Read the `deliveryPolicy` member; anything without it stays manual."""
    if not isinstance(document, dict) or 'deliveryPolicy' not in document:
        return default_policy()
    return normalize_policy(document.get('deliveryPolicy'))


def load_file(path):
    """Load a policy from a config document; a missing file or member is manual."""
    if not path:
        return default_policy()
    config_path = Path(path)
    if not config_path.is_file():
        return default_policy()
    try:
        document = json.loads(config_path.read_text(encoding='utf-8'))
    except (OSError, ValueError) as error:
        raise DeliveryPolicyError('delivery_policy_unreadable',
                                  type(error).__name__) from error
    return from_document(document)


def from_config_paths(*paths):
    """Return the policy from the first config file that declares `deliveryPolicy`.

    Missing files or documents without the member keep the manual default; a
    malformed policy document raises.
    """
    for path in paths:
        if not path:
            continue
        config_path = Path(path)
        if not config_path.is_file():
            continue
        try:
            document = json.loads(config_path.read_text(encoding='utf-8'))
        except (OSError, ValueError) as error:
            raise DeliveryPolicyError('delivery_policy_unreadable',
                                      type(error).__name__) from error
        if isinstance(document, dict) and 'deliveryPolicy' in document:
            return from_document(document)
    return default_policy()


# ------------------------------------------------------- state-dir persistence
#
# AD2 (issue #697): the Auto Evolve Center edits one project's delivery
# policy and persists it beside the project state so a restart reads the same
# configuration back. The file is a thin document — `{"deliveryPolicy": ...}`
# — so `load_file`/`from_document` keep working unchanged, and a missing file
# or member stays the manual default.

def state_policy_path(state_dir):
    return Path(state_dir) / STATE_POLICY_NAME


def configured_for_state_dir(state_dir, *fallback_paths, policy_file=None):
    """Return the explicitly configured delivery policy, or None.

    Precedence: explicit `policy_file` -> `<stateDir>/delivery-policy.json` ->
    fallback config files declaring `deliveryPolicy` -> None. None lets the
    caller distinguish "never configured" (manual default) from a saved
    disabled policy.
    """
    if policy_file:
        return load_file(policy_file)
    if state_dir:
        candidate = state_policy_path(state_dir)
        if candidate.is_file():
            return load_file(candidate)
    for path in fallback_paths:
        if not path:
            continue
        config_path = Path(path)
        if not config_path.is_file():
            continue
        try:
            document = json.loads(config_path.read_text(encoding='utf-8'))
        except (OSError, ValueError) as error:
            raise DeliveryPolicyError('delivery_policy_unreadable',
                                      type(error).__name__) from error
        if isinstance(document, dict) and 'deliveryPolicy' in document:
            return from_document(document)
    return None


def for_state_dir(state_dir, *fallback_paths, policy_file=None):
    """Resolve the delivery policy isolated to one project's state directory."""
    configured = configured_for_state_dir(
        state_dir, *fallback_paths, policy_file=policy_file)
    return configured if configured is not None else default_policy()


def for_host(state_dir, host_path):
    """A host config's delivery policy belongs only to its declared project."""
    if not state_dir or not host_path or not Path(host_path).is_file():
        return None
    try:
        document = json.loads(Path(host_path).read_text(encoding='utf-8'))
    except (OSError, ValueError) as error:
        raise DeliveryPolicyError('delivery_policy_unreadable',
                                  type(error).__name__) from error
    if not isinstance(document, dict) or 'deliveryPolicy' not in document:
        return None
    owner = document.get('stateDir')
    if (not isinstance(owner, str) or not Path(owner).is_absolute()
            or Path(owner).resolve() != Path(state_dir).resolve()):
        return None
    return from_document(document)


def _fsync_directory(path):
    fd = os.open(str(path), os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def save_for_state_dir(state_dir, policy):
    """Atomically write `<stateDir>/delivery-policy.json`.

    The saved document carries only the normalized policy member; callers
    own the revision (the Center bumps it server-side). The temp file and
    the parent directory are both fsynced before the rename is durable.
    """
    normalized = normalize_policy(policy)
    target = state_policy_path(state_dir)
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps({'deliveryPolicy': normalized},
                         ensure_ascii=False, indent=2) + '\n'
    fd, tmp_name = tempfile.mkstemp(prefix='.delivery-policy-', suffix='.tmp',
                                    dir=str(target.parent))
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, target)
        _fsync_directory(target.parent)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return target


# ----------------------------------------------------------------- request

def _refused(code):
    return {'status': 'refused', 'code': code}


def _hex_head(value, detail):
    normalized = _text(value, 'delivery_request_invalid', detail).lower()
    _require(len(normalized) in HEAD_HEX_LENGTHS and set(normalized) <= _HEX,
             'delivery_request_invalid', detail)
    return normalized


def _parse_worktree(selector):
    """A full selector is `id:<repoId>::<absolute path>`; a path alone is not."""
    _require(isinstance(selector, str) and selector.startswith('id:'),
             'delivery_worktree_invalid', 'worktree')
    _require('\n' not in selector and '\r' not in selector,
             'delivery_worktree_invalid', 'worktree')
    repo_id, path = selector[3:].split('::', 1) if '::' in selector[3:] else ('', '')
    _require(repo_id.strip() and path.startswith('/') and len(path) > 1,
             'delivery_worktree_invalid', 'worktree')
    return repo_id.strip(), path


def _normalize_request(value):
    _require(isinstance(value, dict), 'delivery_request_invalid')
    version = value.get('schemaVersion')
    _require(type(version) is int and version == SCHEMA_VERSION,
             'delivery_unknown_version', version)
    task_key = _text(value.get('taskKey'), 'delivery_request_invalid', 'taskKey')
    attempt_id = _text(value.get('attemptId'), 'delivery_request_invalid', 'attemptId')
    reviewed_head = _hex_head(value.get('reviewedHead'), 'reviewedHead')
    live_head = value.get('liveHead')
    if live_head is not None:
        live_head = _hex_head(live_head, 'liveHead')
    repo = _text(value.get('repo'), 'delivery_request_invalid', 'repo')
    worktree = _text(value.get('worktree'), 'delivery_worktree_invalid', 'worktree')
    target = value.get('target')
    _require(isinstance(target, dict), 'delivery_request_invalid', 'target')
    remote = _text(target.get('remote'), 'delivery_request_invalid', 'target.remote')
    branch = _text(target.get('branch'), 'delivery_request_invalid', 'target.branch')
    requested = value.get('requested')
    _require(isinstance(requested, list) and requested,
             'delivery_request_invalid', 'requested')
    actions = []
    for item in requested:
        _require(item in ALLOW_KEYS, 'delivery_request_invalid', 'requested')
        _require(item not in actions, 'delivery_request_invalid', 'requested duplicate')
        actions.append(item)
    agent = value.get('agent')
    if agent is not None:
        agent = _text(agent, 'delivery_request_invalid', 'agent')
    model = value.get('model')
    if model is not None:
        model = _text(model, 'delivery_request_invalid', 'model')
    model_agent = value.get('modelAgent')
    if model_agent is not None:
        model_agent = _text(model_agent, 'delivery_request_invalid', 'modelAgent')
    return {
        'taskKey': task_key,
        'attemptId': attempt_id,
        'reviewedHead': reviewed_head,
        'liveHead': live_head,
        'repo': repo,
        'worktree': worktree,
        'target': {'remote': remote, 'branch': branch},
        'actions': actions,
        'agent': agent,
        'model': model,
        'modelAgent': model_agent,
    }


def evaluate(policy, request):
    """Decide whether one delivery request may start under one policy.

    Returns `{'status': 'ready', 'actions': [...], 'policy': {...}}` or
    `{'status': 'refused', 'code': '<stable code>'}`. The ready envelope records
    the policy version, revision, source and authorized scope against which the
    request was admitted. Unknown request/receipt members are ignored: a
    receipt can carry taskKey/attemptId/reviewedHead, but it can never grant an
    action that `policy.allow` does not.
    """
    try:
        normalized = normalize_policy(policy)
    except DeliveryPolicyError as error:
        code = error.code
        if code not in ('delivery_policy_unknown_version', 'delivery_policy_unreadable'):
            code = 'delivery_policy_invalid'
        return _refused(code)
    if not normalized['enabled']:
        return _refused('delivery_disabled')
    if normalized['target'] is None:
        return _refused('delivery_target_missing')
    try:
        parsed = _normalize_request(request)
    except DeliveryPolicyError as error:
        return _refused(error.code)
    if parsed['repo'] != normalized['target']['repo']:
        return _refused('delivery_repo_mismatch')
    try:
        repo_id, _path = _parse_worktree(parsed['worktree'])
    except DeliveryPolicyError as error:
        return _refused(error.code)
    if repo_id != parsed['repo']:
        return _refused('delivery_worktree_mismatch')
    if parsed['target']['remote'] != normalized['target']['remote'] \
            or parsed['target']['branch'] != normalized['target']['branch']:
        return _refused('delivery_target_mismatch')
    if normalized['agent'] is not None and parsed['agent'] != normalized['agent']:
        return _refused('delivery_agent_mismatch')
    if parsed['model'] is not None and parsed['agent'] is None:
        return _refused('delivery_model_agent_mismatch')
    if parsed['modelAgent'] is not None and parsed['modelAgent'] != parsed['agent']:
        return _refused('delivery_model_agent_mismatch')
    if normalized['model'] is not None and parsed['model'] != normalized['model']:
        return _refused('delivery_model_mismatch')
    for action in parsed['actions']:
        if not normalized['allow'][action]:
            return _refused('delivery_not_authorized')
    return {
        'status': 'ready',
        'actions': parsed['actions'],
        'policy': {
            'version': normalized['schemaVersion'],
            'revision': normalized['revision'],
            'source': normalized['source'],
            'integration': normalized['integration'],
            'allow': dict(normalized['allow']),
        },
    }
