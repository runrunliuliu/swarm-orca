"""Project-level verification and delivery policy for auto-evolve (issue #506).

The generic platform (evidence gates, lifecycle completion, completion
assessment, launch-mode prompt and reconciliation) must not treat swarm-orca's
paths or scripts as the only possible configuration. A project declares its
own policy in `launch.json` (or `auto-evolve-host.json`) under
`projectPolicy`; the defaults below preserve the historical behaviour exactly
when no policy is supplied.

The policy only produces *hints*: it never authorizes a merge, deployment or a
host restart, and it never changes the scheduling state machine.
"""

import copy
import fnmatch
import json
import os
import tempfile
from pathlib import Path

SCHEMA_VERSION = 1
STATE_POLICY_NAME = 'project-policy.json'

# Legacy fallbacks. They keep unconfigured projects byte-for-byte compatible
# with the pre-#506 behaviour; swarm-orca itself ships an explicit policy in
# docs/deploy/auto-evolve-project-policy.swarm-orca.json.
LEGACY_DOCS_ONLY_ROOTS = ('docs/', 'swarm/docs/')
LEGACY_EMPTY_SELECTION = {
    'exitCode': 2,
    'commandContains': ['run_blast.sh', '--range'],
}
LEGACY_COORDINATOR_SKILL_PATH = 'swarm/skills/swarm-orchestration/SKILL.md'

RESTART_LEVELS = ('none', 'suggested', 'required')
E2E_LEVELS = ('not-required', 'suggested', 'required')


class ProjectPolicyError(ValueError):
    """A project policy document that cannot be used safely."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def _require(condition, code, detail=None):
    if not condition:
        raise ProjectPolicyError(code, detail)


def _relative_path(value, code):
    trimmed = value.rstrip('/') if isinstance(value, str) else value
    _require(isinstance(value, str) and value.strip() and trimmed
             and not Path(value).is_absolute()
             and all(part not in ('.', '..', '') for part in trimmed.split('/')),
             code, value)
    return value


def _string_list(value, code):
    _require(isinstance(value, list) and all(isinstance(item, str) and item.strip()
                                            for item in value), code)
    return list(value)


def _normalize_delivery_fields(value, code):
    _require(isinstance(value, dict), code)
    restart_scope = value.get('restartScope', 'none')
    _require(isinstance(restart_scope, str) and restart_scope.strip(), code, 'restartScope')
    restart_level = value.get('restartLevel', 'none')
    _require(restart_level in RESTART_LEVELS, code, 'restartLevel')
    e2e_level = value.get('e2eLevel', 'not-required')
    _require(e2e_level in E2E_LEVELS, code, 'e2eLevel')
    after_merge = value.get('afterMerge', False)
    _require(isinstance(after_merge, bool), code, 'afterMerge')
    targets = _string_list(value.get('targets', []), code + '_targets')
    hint = value.get('hint', '')
    _require(isinstance(hint, str), code + '_hint')
    checklist = _string_list(value.get('checklist', []), code + '_checklist')
    return {
        'restartScope': restart_scope.strip(),
        'restartLevel': restart_level,
        'e2eLevel': e2e_level,
        'afterMerge': after_merge,
        'targets': targets,
        'hint': hint,
        'checklist': checklist,
    }


def _normalize_rule(value, index):
    code = 'project_policy_rule_invalid'
    _require(isinstance(value, dict), code, index)
    rule_id = value.get('id')
    _require(isinstance(rule_id, str) and rule_id.strip(), code, 'id')
    paths = _string_list(value.get('paths'), 'project_policy_rule_paths')
    _require(bool(paths), 'project_policy_rule_paths', rule_id)
    fields = _normalize_delivery_fields(value, code)
    return {'id': rule_id.strip(), 'paths': paths, **fields}


def default_policy():
    """The backward-compatible policy used when a project configures none."""
    return {
        'schemaVersion': SCHEMA_VERSION,
        'docsOnlyRoots': list(LEGACY_DOCS_ONLY_ROOTS),
        'emptySelection': copy.deepcopy(LEGACY_EMPTY_SELECTION),
        'coordinatorSkillPath': LEGACY_COORDINATOR_SKILL_PATH,
        'restartRules': [],
        'defaultDelivery': {
            'restartScope': 'none',
            'restartLevel': 'none',
            'e2eLevel': 'not-required',
            'afterMerge': False,
            'targets': [],
            'hint': '',
            'checklist': [],
        },
    }


def normalize_policy(value):
    """Validate and normalize a project policy mapping; None means defaults."""
    if value is None:
        return default_policy()
    _require(isinstance(value, dict), 'project_policy_invalid')
    base = default_policy()
    version = value.get('schemaVersion', SCHEMA_VERSION)
    _require(version == SCHEMA_VERSION, 'project_policy_schema_version', version)
    if 'docsOnlyRoots' in value:
        roots = _string_list(value['docsOnlyRoots'], 'project_policy_docs_only_roots')
        for root in roots:
            _relative_path(root, 'project_policy_docs_only_roots')
            _require(root.endswith('/'), 'project_policy_docs_only_roots', root)
        base['docsOnlyRoots'] = roots
    if 'emptySelection' in value:
        selection = value['emptySelection']
        if selection is None:
            base['emptySelection'] = None
        else:
            _require(isinstance(selection, dict), 'project_policy_empty_selection_invalid')
            exit_code = selection.get('exitCode', 2)
            _require(type(exit_code) is int, 'project_policy_empty_selection_invalid', 'exitCode')
            contains = selection.get('commandContains', selection.get('commandIncludes'))
            contains = _string_list(contains, 'project_policy_empty_selection_invalid')
            _require(bool(contains), 'project_policy_empty_selection_invalid',
                     'commandContains')
            base['emptySelection'] = {'exitCode': exit_code, 'commandContains': contains}
    if 'coordinatorSkillPath' in value:
        base['coordinatorSkillPath'] = _relative_path(
            value['coordinatorSkillPath'], 'project_policy_coordinator_skill_path')
    if 'restartRules' in value:
        rules = value['restartRules']
        _require(isinstance(rules, list), 'project_policy_restart_rules_invalid')
        normalized = [_normalize_rule(item, index) for index, item in enumerate(rules)]
        ids = [rule['id'] for rule in normalized]
        _require(len(ids) == len(set(ids)), 'project_policy_restart_rules_invalid', 'duplicate id')
        base['restartRules'] = normalized
    if 'defaultDelivery' in value:
        base['defaultDelivery'] = _normalize_delivery_fields(
            value['defaultDelivery'], 'project_policy_default_delivery_invalid')
    return base


def from_document(document):
    """Read the `projectPolicy` member of a project config document."""
    if document is None:
        return default_policy()
    _require(isinstance(document, dict), 'project_policy_document_invalid')
    return normalize_policy(document.get('projectPolicy'))


def load_file(path):
    """Load a policy from a JSON config file; a missing file uses defaults."""
    if not path:
        return default_policy()
    config_path = Path(path)
    if not config_path.is_file():
        return default_policy()
    try:
        document = json.loads(config_path.read_text())
    except (OSError, ValueError) as error:
        raise ProjectPolicyError('project_policy_unreadable', type(error).__name__) from error
    if isinstance(document, dict) and 'projectPolicy' in document:
        return from_document(document)
    return normalize_policy(document)


# ------------------------------------------------------------------ evidence

def docs_only_path(path, policy=None):
    policy = normalize_policy(policy)
    if isinstance(policy['docsOnlyRoots'], tuple):
        roots = policy['docsOnlyRoots']
    else:
        roots = tuple(policy['docsOnlyRoots'])
    if roots and path.startswith(roots):
        return True
    return '/' not in path and path.endswith('.md')


def docs_only(changed_paths, policy=None):
    return bool(changed_paths) and all(
        docs_only_path(item['path'], policy) for item in changed_paths)


def empty_selection_matches(run, policy=None):
    """True when a non-zero run is the configured empty-selection probe."""
    policy = normalize_policy(policy)
    rule = policy.get('emptySelection')
    if not isinstance(rule, dict) or not isinstance(run, dict):
        return False
    if run.get('exitCode') != rule.get('exitCode'):
        return False
    command = run.get('command')
    if not isinstance(command, str):
        return False
    return all(fragment in command for fragment in rule.get('commandContains', []))


def coordinator_skill_path(policy=None):
    return normalize_policy(policy)['coordinatorSkillPath']


# ------------------------------------------------------------------ delivery

def _path_matches(path, pattern):
    if pattern.endswith('/'):
        return path.startswith(pattern)
    if any(char in pattern for char in '*?['):
        return fnmatch.fnmatchcase(path, pattern)
    return path == pattern


def _rule_matches(rule, path):
    return any(_path_matches(path, pattern) for pattern in rule['paths'])


def _level_max(levels, order):
    return max(levels, key=order.index) if levels else order[0]


def delivery_hint(changed_paths, policy=None):
    """Derive the post-merge verification/restart hint for changed paths.

    A change whose paths are all documentation always uses the project's
    default delivery hint. Otherwise the first matching rule in declaration
    order wins per path; matched rules are aggregated so a change spanning
    several runtimes reports every required target.
    """
    policy = normalize_policy(policy)
    default = policy['defaultDelivery']
    paths = [item['path'] if isinstance(item, dict) else item
             for item in (changed_paths or [])]
    if not paths or docs_only([{'path': path} for path in paths], policy):
        return {**default, 'restartScopes': [default['restartScope']],
                'ruleIds': [], 'offlineOnly': bool(paths)}
    matched_ids = set()
    for path in paths:
        if docs_only_path(path, policy):
            continue
        for rule in policy['restartRules']:
            if _rule_matches(rule, path):
                matched_ids.add(rule['id'])
                break
    matched = [rule for rule in policy['restartRules'] if rule['id'] in matched_ids]
    if not matched:
        return {**default, 'restartScopes': [default['restartScope']],
                'ruleIds': [], 'offlineOnly': False}
    restart_scopes = list(dict.fromkeys(rule['restartScope'] for rule in matched))
    targets = list(dict.fromkeys(
        target for rule in matched for target in rule['targets']))
    checklist = list(dict.fromkeys(
        item for rule in matched for item in rule['checklist']))
    hints = list(dict.fromkeys(rule['hint'] for rule in matched if rule['hint']))
    return {
        'restartScope': matched[0]['restartScope'],
        'restartScopes': restart_scopes,
        'restartLevel': _level_max([rule['restartLevel'] for rule in matched],
                                   RESTART_LEVELS),
        'e2eLevel': _level_max([rule['e2eLevel'] for rule in matched], E2E_LEVELS),
        'afterMerge': any(rule['afterMerge'] for rule in matched),
        'targets': targets,
        'hint': ' '.join(hints),
        'checklist': checklist,
        'ruleIds': [rule['id'] for rule in matched],
        'offlineOnly': False,
    }


def startup_prompt_addendum(policy=None):
    """Requirement added to the development prompt when restart rules exist."""
    policy = normalize_policy(policy)
    rules = policy['restartRules']
    if not rules:
        return ''
    return ('本项目的交付策略包含按改动路径匹配的重启/实机验证规则：若本次改动命中规则，'
            'report.md 必须附上对应规则的合并后重启与实机复核清单。离线验证通过不等于'
            '实机验证；仍不得自动合并、部署或重启宿主。')


def for_host(state_dir, host_path):
    """A host policy belongs only to its declared project."""
    if not state_dir or not host_path or not Path(host_path).is_file():
        return None
    try:
        document = json.loads(Path(host_path).read_text())
    except (OSError, ValueError) as error:
        raise ProjectPolicyError('project_policy_unreadable', type(error).__name__) from error
    if not isinstance(document, dict) or 'projectPolicy' not in document:
        return None
    owner = document.get('stateDir')
    if (not isinstance(owner, str) or not Path(owner).is_absolute()
            or Path(owner).resolve() != Path(state_dir).resolve()):
        return None
    return from_document(document)


def from_config_paths(*paths):
    """Return the policy from the first config file that declares `projectPolicy`.

    `launch.json` is preferred and `host.json` is the optional fallback.
    Missing files use the legacy defaults; a malformed policy raises.
    """
    for path in paths:
        if not path:
            continue
        config_path = Path(path)
        if not config_path.is_file():
            continue
        try:
            document = json.loads(config_path.read_text())
        except (OSError, ValueError) as error:
            raise ProjectPolicyError('project_policy_unreadable',
                                     type(error).__name__) from error
        if isinstance(document, dict) and 'projectPolicy' in document:
            return from_document(document)
    return default_policy()


def state_policy_path(state_dir):
    return Path(state_dir) / STATE_POLICY_NAME


def configured_for_state_dir(state_dir, *fallback_paths, policy_file=None):
    """Return the explicitly configured policy for one state directory, or None.

    Precedence: explicit `policy_file` -> `<stateDir>/project-policy.json` ->
    optional fallback config files declaring `projectPolicy` -> None.
    Returning None lets callers preserve stored change-summary hints when no
    project policy file is configured.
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
            document = json.loads(config_path.read_text())
        except (OSError, ValueError) as error:
            raise ProjectPolicyError('project_policy_unreadable',
                                     type(error).__name__) from error
        if isinstance(document, dict) and 'projectPolicy' in document:
            return from_document(document)
    return None


def for_state_dir(state_dir, *fallback_paths, policy_file=None):
    """Resolve the policy isolated to one project's state directory.

    Precedence: explicit `policy_file` -> `<stateDir>/project-policy.json` ->
    optional fallback config files (`launch.json` / `host.json`) -> defaults.
    """
    configured = configured_for_state_dir(
        state_dir, *fallback_paths, policy_file=policy_file)
    return configured if configured is not None else default_policy()


def save_for_state_dir(state_dir, policy):
    """Atomically write `<stateDir>/project-policy.json` for downstream tools."""
    normalized = normalize_policy(policy)
    target = state_policy_path(state_dir)
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(normalized, ensure_ascii=False, indent=2) + '\n'
    fd, tmp_name = tempfile.mkstemp(prefix='.project-policy-', suffix='.tmp',
                                    dir=str(target.parent))
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, target)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return target
