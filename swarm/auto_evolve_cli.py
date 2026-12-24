#!/usr/bin/env python3
"""Operator CLI for auto-evolve: status, pause/resume, takeover, cancel,
decisions, review registration and the Markdown morning report (AE-10).

Every command prints JSON except ``report``, which prints Markdown. Mutating
commands bridge the per-task ledger and the scheduler store through
``auto_evolve_ops``; refusals exit 1 with ``{ok:false,error:{code,message}}``
on stderr. This tool sends no RPC and never creates a PR, merges or closes
an issue.
"""

import argparse
import json
import sqlite3
import sys
from pathlib import Path

sys.dont_write_bytecode = True

import auto_evolve_goals as goals
import auto_evolve_lifecycle as lifecycle
import auto_evolve_live_config as live_config
import auto_evolve_ops as ops
import auto_evolve_project_policy as project_policy
import auto_evolve_scheduler as scheduler


def _policy(args):
    return project_policy.configured_for_state_dir(
        args.state_dir, policy_file=getattr(args, 'policy_file', None))


def _run(args):
    command = args.command
    if command == 'status':
        return ops.collect_status(args.state_dir, policy=_policy(args))
    if command == 'facts':
        return ops.collect_facts(args.state_dir, at=args.at, policy=_policy(args))
    if command == 'pause':
        return ops.pause(args.state_dir, scope=args.scope, target=args.target,
                         code=args.code, reason=args.reason,
                         evidence={'detail': args.detail} if args.detail else None,
                         at=args.at)
    if command == 'resume':
        return ops.resume(args.state_dir, scope=args.scope, target=args.target,
                          actor=args.actor, reason=args.reason,
                          recovery_basis=args.recovery_basis, facts=args.facts,
                          at=args.at)
    if command == 'revoke-authorization':
        return ops.revoke_authorization(
            args.state_dir, auth_id=args.auth_id, actor=args.actor,
            reason=args.reason, at=args.at)
    if command == 'rebind-runtime':
        return ops.rebind_runtime(
            args.state_dir,
            runtime_id=args.runtime_id,
            actor=args.actor,
            reason=args.reason,
            expected_repo=args.expected_repo,
            expected_provider_identity=json.loads(args.expected_provider_identity),
            at=args.at,
        )
    if command == 'takeover':
        return ops.takeover(args.state_dir, args.attempt_id, process=args.process,
                            reason=args.reason, detail=args.detail,
                            task_key=args.task_key, at=args.at)
    if command == 'cancel':
        facts = json.loads(Path(args.facts).read_text()) if args.facts else None
        return ops.cancel(args.state_dir, args.attempt_id,
                          termination=args.termination, proof=args.proof,
                          reason=args.reason, allow_auto_retry=args.allow_auto_retry,
                          facts=facts, task_key=args.task_key, at=args.at)
    if command == 'request-decision':
        options = [item.strip() for item in args.options.split(',')] \
            if args.options else None
        return ops.request_decision(
            args.state_dir, args.attempt_id, question=args.question,
            options=options, valid_until=args.valid_until,
            card=json.loads(args.card) if args.card else None,
            task_key=args.task_key, at=args.at)
    if command == 'decide':
        facts = json.loads(Path(args.facts).read_text()) if args.facts else None
        return ops.decide(args.state_dir, args.attempt_id, choice=args.choice,
                          decided_by=args.decided_by, facts=facts,
                          task_key=args.task_key, at=args.at)
    if command == 'review':
        return ops.record_review(args.state_dir, args.attempt_id,
                                 verdict=args.verdict, reviewer=args.reviewer,
                                 reviewed_head=args.reviewed_head, notes=args.notes,
                                 task_key=args.task_key, at=args.at,
                                 policy=_policy(args))
    if command == 'report':
        snapshot = json.loads(Path(args.snapshot).read_text()) if args.snapshot else None
        report = ops.morning_report(args.state_dir, snapshot=snapshot, at=args.at,
                                    policy=_policy(args))
        if args.out:
            Path(args.out).write_text(report)
            return {'ok': True, 'report': str(args.out), 'bytes': len(report)}
        return report
    if command == 'live-config':
        return live_config.execute(args.host_config, json.loads(args.request),
                                   state_dirs=args.state_dir, at=args.at)
    if command == 'goals':
        root = ops.state_root(args.state_dir)
        history = goals.versions(root)
        return {'ok': True, 'stateDir': str(root),
                'current': goals.public_goals(history[-1] if history else None),
                'versions': [{'version': item['version'], 'at': item['at'],
                              'updatedBy': item['updatedBy'],
                              'authoritative': item.get('authoritative') is True,
                              'goals': len(item['goals']),
                              'deferred': sum(g['deferred'] for g in item['goals'])}
                             for item in history]}
    if command == 'goals-save':
        root = ops.state_root(args.state_dir)
        document = json.loads(Path(args.file).read_text())
        record = goals.save(
            root, document.get('goals')
            if isinstance(document, dict) else document,
            at=args.at, actor=args.actor,
            authoritative=(document.get('authoritative')
                           if isinstance(document, dict) else None))
        return {'ok': True, 'version': record['version'], 'at': record['at'],
                'goals': len(record['goals'])}
    if command == 'goals-compare':
        root = ops.state_root(args.state_dir)
        if args.snapshot:
            document = json.loads(Path(args.snapshot).read_text())
            snapshot = document.get('snapshot') \
                if isinstance(document, dict) \
                and isinstance(document.get('snapshot'), dict) else document
            section = goals.read_comparison(root, snapshot)
            return {'ok': True, 'snapshot': 'explicit', **section}
        comparison = goals.read_latest_comparison(root)
        if comparison is None:
            return {'ok': True, 'comparison': None,
                    'reason': 'no_snapshot_recorded'}
        return {'ok': True, 'comparison': comparison}
    if command == 'goals-stats':
        root = ops.state_root(args.state_dir)
        return {'ok': True, **goals.version_stats(root)}
    raise ops.OpsError('unknown_command', command)


def _parser():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)

    def base(name, help_text):
        command = commands.add_parser(name, help=help_text)
        command.add_argument('--state-dir', required=True)
        command.add_argument('--at', type=int,
                             help='evaluation timestamp (ms); default now')
        return command

    status_cmd = base('status', 'merged scheduler + ledger status as JSON')
    status_cmd.add_argument('--policy-file', help='optional project policy or launch JSON')
    facts_cmd = base('facts', 'fresh read-only facts document as JSON')
    facts_cmd.add_argument('--policy-file', help='optional project policy or launch JSON')

    pause = base('pause', 'persist a refill stop')
    pause.add_argument('--scope', required=True, choices=sorted(scheduler.STOP_SCOPES))
    pause.add_argument('--target', default='')
    pause.add_argument('--code', default='user_pause',
                       choices=sorted(scheduler.STOP_CODES))
    pause.add_argument('--reason', required=True)
    pause.add_argument('--detail')

    resume = base('resume', 'clear a stop after a fresh facts re-read')
    resume.add_argument('--scope', required=True, choices=sorted(scheduler.STOP_SCOPES))
    resume.add_argument('--target', default='')
    resume.add_argument('--actor', required=True)
    resume.add_argument('--reason', required=True)
    resume.add_argument('--recovery-basis', required=True)
    resume.add_argument('--facts', required=True,
                        help='facts JSON produced by the facts command')

    revoke_auth = base('revoke-authorization',
                       'revoke the active authorization before its deadline')
    revoke_auth.add_argument('--auth-id',
                             help='optional active authId guard')
    revoke_auth.add_argument('--actor', required=True)
    revoke_auth.add_argument('--reason', required=True)

    rebind = base('rebind-runtime',
                  'rebind the active authorization to a new runtimeId after restart')
    rebind.add_argument('--runtime-id', required=True)
    rebind.add_argument('--actor', required=True)
    rebind.add_argument('--reason', required=True)
    rebind.add_argument('--expected-repo', required=True)
    rebind.add_argument('--expected-provider-identity', required=True,
                        help='JSON object with provider, host, owner, repo')

    def attempt(name, help_text):
        command = base(name, help_text)
        command.add_argument('--attempt-id', required=True)
        command.add_argument('--task-key')
        return command

    takeover = attempt('takeover', 'hand the attempt to a human')
    takeover.add_argument('--process', default='unknown',
                          choices=('running', 'exited', 'unknown'))
    takeover.add_argument('--reason', required=True)
    takeover.add_argument('--detail')

    cancel = attempt('cancel', 'cancel with proven termination or never-started')
    cancel.add_argument('--termination', required=True,
                        choices=('exited', 'never_started'))
    cancel.add_argument('--proof', required=True)
    cancel.add_argument('--reason', required=True)
    cancel.add_argument('--allow-auto-retry', action='store_true')
    cancel.add_argument('--facts',
                        help='reconcile facts JSON; required for never_started')

    request = attempt('request-decision', 'record a pending decision')
    request.add_argument('--question', required=True)
    request.add_argument('--options', help='comma-separated choices')
    request.add_argument('--card', help='decision center context as JSON')
    request.add_argument('--valid-until', type=int,
                         help='decision validity bound (ms)')

    decide = attempt('decide', 'resolve a pending decision')
    decide.add_argument('--choice', required=True)
    decide.add_argument('--decided-by', required=True)
    decide.add_argument('--facts',
                        help='optional fresh facts JSON recorded with the decision')

    review = attempt('review', 'register an accepted/rejected review')
    review.add_argument('--verdict', required=True, choices=('accepted', 'rejected'))
    review.add_argument('--reviewer', required=True)
    review.add_argument('--reviewed-head', required=True)
    review.add_argument('--notes')
    review.add_argument('--policy-file', help='optional project policy or launch JSON')

    report = base('report', 'render the Markdown morning report')
    report.add_argument('--snapshot',
                        help='plan snapshot JSON for PR links; none means no links')
    report.add_argument('--out', help='write the report to this file')
    report.add_argument('--policy-file', help='optional project policy or launch JSON')

    live = commands.add_parser('live-config',
                               help='read/write the live node of auto-evolve-host.json')
    live.add_argument('--host-config', required=True)
    live.add_argument('--state-dir', action='append', default=[])
    live.add_argument('--request', required=True)
    live.add_argument('--at', type=int)

    goals_show = base('goals', 'show the current goals version and history')

    goals_save = base('goals-save', 'append a new goals version from a JSON file')
    goals_save.add_argument('--file', required=True,
                            help='JSON with a goals list or full document')
    goals_save.add_argument('--actor', default='operator')

    goals_compare = base('goals-compare',
                         'read-only rule-baseline vs goals ranking comparison')
    goals_compare.add_argument('--snapshot',
                               help='frozen snapshot JSON; default latest tick snapshot')

    base('goals-stats', 'per-goal-version outcomes over executed attempts')
    return parser


def main(argv=None):
    args = _parser().parse_args(argv)
    try:
        result = _run(args)
        if isinstance(result, str):
            print(result)
        else:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except (ops.OpsError, lifecycle.LifecycleError, scheduler.SchedulerError,
            live_config.LiveConfigError, goals.GoalsError, OSError, ValueError,
            TypeError, KeyError, sqlite3.Error) as error:
        code = getattr(error, 'code', None) or type(error).__name__
        message = str(error) if isinstance(
            error, (ops.OpsError, lifecycle.LifecycleError, scheduler.SchedulerError,
                    live_config.LiveConfigError, goals.GoalsError,
                    project_policy.ProjectPolicyError, OSError)) else type(error).__name__
        output = {'ok': False, 'error': {'code': code, 'message': message}}
        if getattr(error, 'detail', None) is not None:
            output['error']['detail'] = error.detail
        print(json.dumps(output, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
