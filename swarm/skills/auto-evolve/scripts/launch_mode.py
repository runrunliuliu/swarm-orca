#!/usr/bin/env python3
"""Choose single vs swarm for an auto-evolve launch and build the Coordinator prompt.

Standard library only: no RPC, no filesystem writes, no environment reads. The skill
supplies issue facts and the operator's authorization; the returned verdict is what the
final report must quote, so two operators reading the same inputs get the same answer.
"""
import argparse
import json
import sys
from pathlib import Path
from typing import Any, Dict, Mapping, Optional

# A caller may forget `python3 -B`; a runtime run must never write bytecode into the skill
# artifact it is shipped in (issue #201).
sys.dont_write_bytecode = True

MODE_SINGLE = 'single'
MODE_SWARM = 'swarm'
MODE_BLOCKED = 'blocked'

MAX_MAX_WORKERS = 1000
UNLIMITED_BUDGET = 'unlimited'
SWARM_COORDINATOR_SKILL_PATH = 'swarm/skills/swarm-orchestration/SKILL.md'

# Positive signals: each one says a single handoff may be the wrong shape. They are not
# sufficient on their own; authorization still has to allow swarm. cross_repo is reported as a
# signal but blocks: this entry launches exactly one worktree, so it cannot authorize the
# per-repository worktrees such a task needs.
SIGNAL_KEYS = ('requires_parallel_roles', 'requires_dag', 'cross_repo')
BLOCKING_SIGNALS = ('cross_repo',)


def parse_max_workers(value: Any) -> Optional[int]:
    """Return a valid cap, or None for blank, non-numeric, out-of-range or boolean input."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        parsed = value
    elif isinstance(value, str) and value.strip().isdigit():
        parsed = int(value.strip())
    else:
        return None
    return parsed if 1 <= parsed <= MAX_MAX_WORKERS else None


def _flag(mapping: Mapping[str, Any], key: str) -> bool:
    return mapping.get(key) is True


def _positive_signals(facts: Mapping[str, Any]) -> list:
    return [key for key in SIGNAL_KEYS if _flag(facts, key)]


def _blocked(base: Dict[str, Any], reason: str) -> Dict[str, Any]:
    return {**base, 'mode': MODE_BLOCKED, 'reason': reason}


def _valid_budget(value: Any) -> bool:
    if value == UNLIMITED_BUDGET:
        return True
    if isinstance(value, bool):
        return False
    try:
        return float(value) > 0
    except (TypeError, ValueError):
        return False


def decide_launch_mode(
    facts: Mapping[str, Any], authorization: Mapping[str, Any]
) -> Dict[str, Any]:
    """Return {mode, reason, signals, max_workers, policy}.

    Order matters: an out-of-scope task blocks first (deploy/merge, several write repositories), a
    single check settles next, then a positive signal needs a supported benefit argument before
    authorization and a complete unattended policy are inspected. Nothing is defaulted except what
    the caller passes: a missing max_workers or budget is a named gap, never 4 and never
    "unlimited".
    """
    facts = facts or {}
    authorization = authorization or {}
    signals = _positive_signals(facts)
    base: Dict[str, Any] = {
        'mode': MODE_SINGLE,
        'reason': 'no swarm signal',
        'signals': signals,
        'max_workers': None,
        'policy': None,
    }
    if _flag(facts, 'needs_deploy_or_merge'):
        return _blocked(
            base,
            'task needs deploy, merge or restart; auto-evolve does not authorize those actions',
        )
    blocking = [key for key in BLOCKING_SIGNALS if _flag(facts, key)]
    if blocking:
        return _blocked(
            base,
            'task needs writes in several repositories; this entry launches one worktree and '
            'cannot authorize per-repository worktrees or write owners',
        )
    if _flag(facts, 'single_check_suffices'):
        return {**base, 'reason': 'one check or experiment settles the task'}
    if not signals:
        return base
    if not _flag(facts, 'swarm_benefit_argued'):
        return {
            **base,
            'reason': 'swarm signal present but the benefit argument is missing or unsupported',
        }
    if not _flag(authorization, 'allows_swarm'):
        return {**base, 'reason': 'swarm signal present but swarm is not authorized'}
    raw_max_workers = authorization.get('max_workers')
    max_workers = parse_max_workers(raw_max_workers)
    if max_workers is None:
        if raw_max_workers is None:
            return _blocked(
                base,
                'max_workers authorization is missing; the user must state it (1-1000)',
            )
        return _blocked(base, 'max_workers is not a whole number from 1 to 1000')
    budget = authorization.get('budget')
    if budget is None or budget == '':
        return _blocked(base, 'budget authorization is missing')
    if not _valid_budget(budget):
        return _blocked(base, 'budget must be "unlimited" or a positive number')
    if authorization.get('write_scope') != 'worktree':
        return _blocked(base, 'write_scope must be "worktree" for an unattended swarm')
    if authorization.get('merge_deploy') is not False:
        return _blocked(base, 'merge_deploy must be explicitly false')
    issue_url = facts.get('issue_url')
    if not isinstance(issue_url, str) or not issue_url.strip():
        return _blocked(base, 'swarm needs a linked issue URL')
    return {
        'mode': MODE_SWARM,
        'reason': 'positive signals: ' + ', '.join(signals),
        'signals': signals,
        'max_workers': max_workers,
        'policy': {
            'budget': budget,
            'write_scope': 'worktree',
            'merge_deploy': False,
        },
    }


def _coordinator_skill_path(policy: Any, override: Any) -> str:
    candidate = override
    if candidate is None and isinstance(policy, Mapping):
        candidate = policy.get('coordinatorSkillPath')
    if candidate is None:
        return SWARM_COORDINATOR_SKILL_PATH
    if (not isinstance(candidate, str) or not candidate.strip()
            or candidate.strip().startswith('/')
            or '..' in candidate.strip().split('/')):
        raise ValueError('coordinatorSkillPath must be a non-empty relative path')
    return candidate.strip()


def build_swarm_prompt(
    *,
    issue_url: str,
    repo_path: Optional[str] = None,
    base_ref: Optional[str] = None,
    max_workers: Any = None,
    budget: Any = UNLIMITED_BUDGET,
    write_scope: str = 'worktree',
    merge_deploy: bool = False,
    coordinator_skill_path: Optional[str] = None,
    policy: Optional[Mapping[str, Any]] = None,
) -> str:
    """Build the first prompt for a Coordinator launch with an explicit, unattended policy.

    The prompt states the authorization instead of asking for it, so the Coordinator can
    start without a round trip. Inputs that would widen authority raise ValueError rather
    than being silently rewritten.
    """
    if not isinstance(issue_url, str) or not issue_url.strip():
        raise ValueError('issue_url is required for a swarm prompt')
    workers = parse_max_workers(max_workers)
    if max_workers is None:
        raise ValueError('max_workers is required for a swarm prompt (1-1000)')
    if workers is None:
        raise ValueError('max_workers must be a whole number from 1 to 1000')
    if not _valid_budget(budget):
        raise ValueError('budget must be "unlimited" or a positive number')
    if write_scope != 'worktree':
        raise ValueError('write_scope must be "worktree"')
    if merge_deploy is not False:
        raise ValueError('merge_deploy must be false')
    skill_path = _coordinator_skill_path(policy, coordinator_skill_path)

    location = ''
    if isinstance(repo_path, str) and repo_path.strip():
        location = f'；仓库 {repo_path.strip()}'
        if isinstance(base_ref, str) and base_ref.strip():
            location += f'，基线 {base_ref.strip()}'
    budget_line = (
        '预算：不设上限（用户已授权）。'
        if budget == UNLIMITED_BUDGET
        else f'预算：{budget}（用户已授权）。'
    )
    lines = [
        f'以 Swarm Coordinator 模式开始工作；先完整读取 {skill_path} 再动手。',
        f'目标：{issue_url.strip()}{location}。',
        f'max_workers={workers}；含审查、集成、嵌套与讨论用 agent，不另开 Run 绕过该上限。',
        budget_line,
        '可写范围：仅本 worktree；不要修改 primary checkout 或其他工作区。',
        '不允许合并、部署、重启服务或关闭 issue；交付时只提交与报告，合并与部署另行授权。',
        '开工前先把任务源落盘为一个文件（issue 正文 + 本次授权），把路径与 SHA 报给我，并以它作为任务源。',
        '以上授权已足够无人值守开工；只有出现本 prompt 未覆盖的新权限需求时才停下来问。',
    ]
    return '\n'.join(lines)


def plan_launch(
    facts: Mapping[str, Any], authorization: Mapping[str, Any]
) -> Dict[str, Any]:
    """Return the decision plus, for swarm, the exact prompt to pass as startupPrompt."""
    decision = decide_launch_mode(facts, authorization)
    prompt = None
    if decision['mode'] == MODE_SWARM:
        prompt = build_swarm_prompt(
            issue_url=facts['issue_url'],
            repo_path=facts.get('repo_path'),
            base_ref=facts.get('base_ref'),
            max_workers=decision['max_workers'],
            budget=decision['policy']['budget'],
            write_scope=decision['policy']['write_scope'],
            merge_deploy=decision['policy']['merge_deploy'],
            policy=facts.get('projectPolicy'),
        )
    return {'decision': decision, 'prompt': prompt}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description='Decide single/swarm for an auto-evolve launch; prints JSON, never sends RPC.'
    )
    parser.add_argument('--facts-file', required=True, help='JSON object with issue facts')
    parser.add_argument(
        '--authorization-file', required=True, help='JSON object with the operator authorization'
    )
    args = parser.parse_args(argv)
    facts = json.loads(Path(args.facts_file).read_text())
    authorization = json.loads(Path(args.authorization_file).read_text())
    print(json.dumps(plan_launch(facts, authorization), ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
