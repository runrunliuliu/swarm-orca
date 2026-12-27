"""Shared skill imports and RPC scope checks for one Auto Evolve tick."""

import sys
from pathlib import Path

CODE = Path(__file__).resolve().parent
sys.path.insert(0, str(CODE / 'skills' / 'auto-evolve' / 'scripts'))

try:
    import launch_mode
    import plan
    import rpc
    import task_tier
    from rpc_transport import RpcError, call
finally:
    sys.path.pop(0)

# Host capability for `terminal.agentTurnEvidence` (issue #433): the read-only
# historical turn-end row used only when the freshness-gated live status cannot
# answer. Older hosts never advertise it and the attempt simply keeps holding.
TURN_EVIDENCE_CAPABILITY = 'terminal.agent-turn-evidence.v1'


def blocking_stops(stops, request):
    result = []
    pools = {request['poolId']}
    mentor = request.get('mentor')
    if isinstance(mentor, dict) and isinstance(mentor.get('poolId'), str):
        # Issue #526: a mentored request is blocked by a stop on either pool.
        pools.add(mentor['poolId'])
    for stop in stops:
        scope = stop.get('scope')
        if scope == 'repo' and stop.get('target') != request['repo']:
            continue
        if scope == 'pool' and stop.get('target') not in pools:
            continue
        if scope == 'path' and stop.get('target') != request.get('taskKey'):
            continue
        result.append(stop)
    return result


def complete(listing):
    scope = listing.get('hostScope') or {}
    return (listing.get('truncated') is False and 'local' in scope.get('hostIds', [])
            and scope.get('omittedHostIds') == [])
