"""Capacity shared by auto-evolve planning and transactional admission."""


def held_attempts(attempts):
    return [row for row in attempts if row['slot'] == 'held' or row['reservation'] == 'held']


def capacity(scope, held, limits=None, *, blocked=False, pool_id=None):
    """Describe the only pool eligible to refill when a slot is occupied."""
    limits = limits or {}
    occupied_pools = {row['poolId'] for row in held}
    occupied_pool = next(iter(occupied_pools)) if len(occupied_pools) == 1 else None
    pool = occupied_pool if held else pool_id
    limit = (scope or {}).get('poolConcurrency', {}).get(pool, 1)
    if 'maxActive' in limits:
        limit = min(limit, limits['maxActive'])
    external = limits.get('currentActive', 0)
    count = len(held) + external
    if blocked or external or (held and not occupied_pool):
        reason = 'active_claim_held'
    elif held and pool_id is not None and pool_id != occupied_pool:
        reason = 'concurrency_full'
    else:
        reason = 'concurrency_full' if count >= limit else None
    return {'poolId': pool, 'currentActive': count, 'maxActive': limit, 'reason': reason}


def in_flight_failure(pool):
    """Host-reported subreason for a failed in-flight verification (issue #820).

    Newer hosts set `autoEvolveInFlightFailure` on the pool snapshot when
    `verifyAutoEvolveInFlight` fails closed; older hosts omit it and anything
    malformed reads as absent rather than failing the plan.
    """
    if not isinstance(pool, dict):
        return None
    failure = pool.get('autoEvolveInFlightFailure')
    if not isinstance(failure, dict):
        return None
    reason = failure.get('reason')
    if not isinstance(reason, str) or not reason:
        return None
    result = {'reason': reason}
    detail = failure.get('detail')
    if isinstance(detail, str) and detail:
        result['detail'] = detail
    return result


def in_flight_verified(pool, constraint=None, *, mentor_count=0):
    """Workers require host membership proof. Unconstrained Mentor reads expose counts only."""
    active = pool.get('activeInFlight')
    if (type(active) not in (int, float)
            or pool.get('observationIsAttributed', True) is not True):
        return False
    if constraint is None:
        return active == mentor_count
    return (pool.get('poolId') == constraint['poolId']
            and pool.get('autoEvolveInFlight') == constraint['launches']
            and active == len(constraint['launches']))
