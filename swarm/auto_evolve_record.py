#!/usr/bin/env python3
"""Record auto-evolve attempt facts and acceptance evidence; never sends RPC.

The lifecycle ledger is private state beside the launch intents. This tool only
reads and appends to it: a missing verification refuses ReadyForReview, and an
accepted review does not claim the change was merged.
"""

import argparse
import json
import os
import sys
from pathlib import Path

sys.dont_write_bytecode = True

import auto_evolve_completion as completion
import auto_evolve_evidence as evidence
import auto_evolve_lifecycle as lifecycle
import auto_evolve_project_policy as project_policy


def _state_root(value):
    root = Path(value)
    lifecycle.require(root.is_absolute(), 'absolute_state_dir_required')
    return root.resolve()


def _read_json(path):
    value = json.loads(Path(path).read_text())
    lifecycle.require(isinstance(value, dict), 'evidence_object_required')
    return value


def _merge_state_root(args):
    """Match the desktop center's environment or per-profile configuration."""
    if args.state_dir:
        return _state_root(args.state_dir)
    raw = os.environ.get('ORCA_AUTO_EVOLVE_STATE_DIRS', '')
    dirs = [entry.strip() for entry in raw.split(os.pathsep) if entry.strip()]
    profile = os.environ.get('ORCA_USER_DATA_PATH')
    if not raw and not os.environ.get('ORCA_AUTO_EVOLVE_CENTER') and profile:
        path = _state_root(profile) / 'auto-evolve-center.json'
        config = json.loads(path.read_text(encoding='utf-8'))
        lifecycle.require(isinstance(config, dict) and config.get('schemaVersion') == 1
                          and isinstance(config.get('stateDirs'), list)
                          and isinstance(config.get('scriptPath'), str)
                          and _state_root(config['scriptPath'].strip())
                          == Path(__file__).resolve().with_name('auto_evolve_center.py'),
                          'center_config_invalid')
        dirs = [entry.strip() for entry in config['stateDirs'] if isinstance(entry, str)]
        lifecycle.require(len(dirs) == len(config['stateDirs']), 'center_config_invalid')
    candidates = [root for root in dict.fromkeys(map(_state_root, dirs))
                  if (root / 'ledger' / 'tasks' / args.task_key).is_dir()]
    lifecycle.require(len(candidates) == 1, 'state_dir_unresolved',
                      '%d candidates' % len(candidates))
    return candidates[0]


def _check_archive(args):
    """Preview the tick's archive and review gates without opening a ledger."""
    if args.policy_file:
        lifecycle.require(Path(args.policy_file).is_file(), 'project_policy_unreadable')
    policy = project_policy.load_file(args.policy_file)
    result = completion.assess(
        args.worktree, args.archive_dir, args.base_ref, at=lifecycle.now_ms(),
        attempt_id='check-archive', agent='check-archive', policy=policy)
    if result['verdict'] != 'ready':
        return {**result, 'ok': False}

    change = result['change']
    # Settlement stores each normalized record only once. Carry its original
    # array index as the summary so diagnostics identify the exact rerun.
    runs = []
    seen = set()
    for index, value in enumerate(result['verifications']):
        key = lifecycle.canonical(value)
        if key not in seen:
            seen.add(key)
            runs.append((value, index))
    code, blockers = evidence.review_blockers(change, runs, policy)
    return {'ok': code is None, 'verdict': 'failed' if code else 'ready',
            'reason': code, 'headSha': change['headSha'], 'baseSha': change['baseSha'],
            'changedPathCount': result['changedPathCount'], 'verificationCount': len(runs),
            'offending': [{'index': index, 'command': value['command'],
                           'headSha': value['headSha'], 'passed': value['passed'],
                           'exitCode': value['exitCode']} for value, index in blockers]}


def _run(args):
    if args.command == 'check-archive':
        return _check_archive(args)
    if args.command == 'task-key':
        return {'taskKey': lifecycle.task_key(
            args.repo, {'host': args.host, 'owner': args.owner, 'repo': args.repo_name},
            args.issue)}
    root = (_merge_state_root(args) if args.command == 'record-merge'
            else _state_root(args.state_dir))
    ref = {'taskKey': args.task_key, 'attemptId': getattr(args, 'attempt_id', None)}
    policy = project_policy.configured_for_state_dir(
        root, policy_file=getattr(args, 'policy_file', None))
    if args.command == 'status':
        return evidence.status(root, args.task_key, policy=policy)
    if args.command == 'record-change':
        return evidence.record_change(root, ref, _read_json(args.evidence),
                                      at=args.at, policy=policy)
    if args.command == 'record-verification':
        return evidence.record_verification(root, ref, _read_json(args.evidence),
                                            at=args.at, policy=policy)
    if args.command == 'submit-for-review':
        return evidence.submit_for_review(root, ref, at=args.at, policy=policy)
    if args.command == 'record-review':
        return evidence.record_review(root, ref, {
            'verdict': args.verdict, 'reviewer': args.reviewer,
            'reviewedHeadSha': args.reviewed_head, 'at': args.at or lifecycle.now_ms(),
            'notes': args.notes}, at=args.at, policy=policy)
    if args.command == 'record-merge':
        return evidence.record_merge(root, ref, {
            'merged': not args.not_merged, 'commit': args.commit,
            'at': args.at or lifecycle.now_ms(),
            **({'prUrl': args.pr_url} if args.pr_url else {}),
            **({'reviewedHeadSha': args.reviewed_head}
               if args.reviewed_head else {})}, at=args.at, policy=policy)
    if args.command == 'record-intervention':
        lifecycle.require(args.none or args.kind, 'intervention_kind_required')
        if args.none:
            lifecycle.record_intervention_none(root, ref, at=args.at)
        else:
            lifecycle.record_intervention(root, ref, {
                'at': args.at or lifecycle.now_ms(), 'kind': args.kind,
                'durationSeconds': args.duration_seconds,
                'source': 'estimated' if args.estimated else 'recorded'}, at=args.at)
        return lifecycle.status(root, args.task_key, policy=policy)
    if args.command == 'fail':
        return lifecycle.transition(root, ref, 'Failed', reason=args.reason,
                                    detail=args.detail, at=args.at)
    if args.command == 'cancel':
        return lifecycle.transition(
            root, ref, 'Cancelled', reason=args.reason, detail=args.detail,
            evidence={'proof': args.proof}, termination=args.termination,
            allow_auto_retry=args.allow_auto_retry, at=args.at)
    if args.command == 'takeover':
        return lifecycle.transition(root, ref, 'ManualTakeover', reason=args.reason,
                                    detail=args.detail, at=args.at)
    if args.command == 'release-claim':
        return lifecycle.release_claim(root, args.task_key, args.reason, at=args.at)
    raise lifecycle.LifecycleError('unknown_command', args.command)


def _parser():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)

    check = commands.add_parser('check-archive', help='preview completion gates read-only')
    check.add_argument('--worktree', required=True)
    check.add_argument('--base-ref', required=True)
    check.add_argument('--archive-dir', required=True)
    check.add_argument('--policy-file', help='project policy or launch JSON used by the tick')

    key = commands.add_parser('task-key', help='derive the ledger task key')
    key.add_argument('--repo', required=True, help='explicit id:<repoId>')
    key.add_argument('--issue', required=True, type=int)
    key.add_argument('--host', required=True)
    key.add_argument('--owner', required=True)
    key.add_argument('--repo-name', required=True)

    def record(name, help_text, with_evidence=True):
        command = commands.add_parser(name, help=help_text)
        command.add_argument('--state-dir', required=True)
        command.add_argument('--task-key', required=True)
        command.add_argument('--attempt-id', required=True)
        if with_evidence:
            command.add_argument('--evidence', required=True)
        command.add_argument('--at', type=int)
        return command

    status_command = commands.add_parser('status', help='print the task ledger and gates')
    status_command.add_argument('--state-dir', required=True)
    status_command.add_argument('--task-key', required=True)
    status_command.add_argument('--policy-file', help='optional project policy or launch JSON')

    change_cmd = record('record-change', 'record change evidence and enter Validating')
    change_cmd.add_argument('--policy-file', help='optional project policy or launch JSON')
    verification = record('record-verification', 'record one verification run')
    verification.add_argument('--policy-file', help='optional project policy or launch JSON')
    review = record('record-review', 'record a review verdict', with_evidence=False)
    review.add_argument('--verdict', required=True, choices=('accepted', 'rejected'))
    review.add_argument('--reviewer', required=True)
    review.add_argument('--reviewed-head', required=True)
    review.add_argument('--notes')
    review.add_argument('--policy-file', help='optional project policy or launch JSON')

    submit = commands.add_parser('submit-for-review', help='gate Validating -> ReadyForReview')
    submit.add_argument('--state-dir', required=True)
    submit.add_argument('--task-key', required=True)
    submit.add_argument('--attempt-id', required=True)
    submit.add_argument('--at', type=int)
    submit.add_argument('--policy-file', help='optional project policy or launch JSON')

    merge = commands.add_parser('record-merge', help='record merge state after review')
    merge.add_argument('--policy-file', help='optional project policy or launch JSON')
    merge.add_argument('--state-dir',
                       help='ledger state dir; defaults to the dir holding this '
                            'task key in the Auto Evolve center configuration')
    merge.add_argument('--task-key', required=True)
    merge.add_argument('--attempt-id', required=True)
    state = merge.add_mutually_exclusive_group(required=True)
    state.add_argument('--commit')
    state.add_argument('--not-merged', action='store_true')
    merge.add_argument('--pr-url', help='pull request URL for the recorded outcome')
    merge.add_argument('--reviewed-head',
                       help='head the accepted review covered; must match the ledger')
    merge.add_argument('--at', type=int)

    intervention = commands.add_parser('record-intervention', help='record human time')
    intervention.add_argument('--state-dir', required=True)
    intervention.add_argument('--task-key', required=True)
    intervention.add_argument('--attempt-id', required=True)
    intervention.add_argument('--kind', choices=('decision', 'review', 'takeover',
                                                 'permission', 'rework'))
    intervention.add_argument('--duration-seconds', type=float)
    intervention.add_argument('--duration-unknown', action='store_true')
    intervention.add_argument('--estimated', action='store_true')
    intervention.add_argument('--none', action='store_true', help='explicit zero interventions')
    intervention.add_argument('--at', type=int)

    fail = commands.add_parser('fail', help='end the attempt as Failed')
    fail.add_argument('--state-dir', required=True)
    fail.add_argument('--task-key', required=True)
    fail.add_argument('--attempt-id', required=True)
    fail.add_argument('--reason', required=True)
    fail.add_argument('--detail')
    fail.add_argument('--at', type=int)

    cancel = commands.add_parser('cancel', help='cancel after proving termination')
    cancel.add_argument('--state-dir', required=True)
    cancel.add_argument('--task-key', required=True)
    cancel.add_argument('--attempt-id', required=True)
    cancel.add_argument('--reason', required=True)
    cancel.add_argument('--detail')
    cancel.add_argument('--termination', required=True, choices=('exited', 'never_started'))
    cancel.add_argument('--proof', required=True)
    cancel.add_argument('--allow-auto-retry', action='store_true')
    cancel.add_argument('--at', type=int)

    takeover = commands.add_parser('takeover', help='hand the attempt to a human')
    takeover.add_argument('--state-dir', required=True)
    takeover.add_argument('--task-key', required=True)
    takeover.add_argument('--attempt-id', required=True)
    takeover.add_argument('--reason', required=True)
    takeover.add_argument('--detail')
    takeover.add_argument('--at', type=int)

    release = commands.add_parser('release-claim', help='release an issue claim explicitly')
    release.add_argument('--state-dir', required=True)
    release.add_argument('--task-key', required=True)
    release.add_argument('--reason', required=True)
    release.add_argument('--at', type=int)
    return parser


def main(argv=None):
    args = _parser().parse_args(argv)
    try:
        if getattr(args, 'duration_unknown', False):
            args.duration_seconds = None
        result = _run(args)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1 if args.command == 'check-archive' and not result['ok'] else 0
    except (lifecycle.LifecycleError, OSError, ValueError, TypeError, KeyError) as error:
        code = getattr(error, 'code', None) or type(error).__name__
        message = str(error) if isinstance(
            error, (lifecycle.LifecycleError, project_policy.ProjectPolicyError, OSError)) \
            else type(error).__name__
        output = {'ok': False, 'error': {'code': code, 'message': message}}
        if getattr(error, 'detail', None) is not None:
            output['error']['detail'] = error.detail
        print(json.dumps(output, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
