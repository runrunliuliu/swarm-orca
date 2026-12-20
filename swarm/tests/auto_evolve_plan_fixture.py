"""Frozen authorization, issue and routing inputs for auto-evolve tests."""

NOW = 1_700_000_000_000


def authorization(**overrides):
    value = {
        'repo': 'id:repo-test',
        'providerIdentity': {'provider': 'github', 'host': 'github.com',
                             'owner': 'example', 'repo': 'project'},
        'query': 'is:issue is:open label:agent-ready',
        'labels': ['agent-ready'],
        'excludeLabels': ['blocked'],
        'priorityLabels': {'P0': ['p0'], 'P1': ['p1']},
        'defaultPriority': 'P2',
        'maxSnapshotAgeMs': 300_000,
        'maxLaunchable': 1,
        'concurrency': {'maxActive': 1, 'currentActive': 0},
    }
    value.update(overrides)
    return value


def issue(number, **overrides):
    value = {
        'number': number,
        'title': 'Issue %d' % number,
        'url': 'https://github.com/example/project/issues/%d' % number,
        'state': 'open',
        'labels': ['agent-ready'],
        'body': 'Acceptance:\n- done',
        'assignees': [],
    }
    value.update(overrides)
    return value


def quota(selected='a', **overrides):
    value = {
        'schemaVersion': 1,
        'decisionId': 'decision-1',
        'decidedAt': NOW - 1000,
        'mode': 'auto',
        'taskTier': 'standard',
        'selectedCandidateId': selected,
        'rankedCandidates': [
            {'candidateId': 'a', 'agent': 'pi', 'profile': 'default', 'modelId': 'model',
             'poolId': 'pool', 'eligible': True, 'skipReasons': [], 'summary': 'best'},
            {'candidateId': 'b', 'agent': 'codex', 'profile': 'default', 'modelId': 'model2',
             'poolId': 'pool2', 'eligible': True, 'skipReasons': [], 'summary': 'second'},
        ],
        'poolSnapshots': {
            'pool': {'poolId': 'pool', 'observedAt': NOW - 1000, 'source': 'live_quota',
                     'isStale': False, 'activeInFlight': 0,
                     'admission': {'status': 'admitted'},
                     'primaryWindow': None, 'secondaryWindow': None},
            'pool2': {'poolId': 'pool2', 'observedAt': NOW - 1000, 'source': 'live_quota',
                      'isStale': False, 'activeInFlight': 0,
                      'admission': {'status': 'admitted'},
                      'primaryWindow': None, 'secondaryWindow': None},
        },
    }
    value.update(overrides)
    return value


def snapshot(**overrides):
    value = {
        'schemaVersion': 1,
        'at': NOW,
        'authorization': authorization(),
        'issues': [issue(1)],
        'pullRequests': [],
        'worktrees': [],
        'quotaDecision': quota(),
        'coverage': {
            'issues': {'truncated': False},
            'pullRequests': {'queried': True},
            'worktrees': {'truncated': False,
                          'hostScope': {'hostIds': ['local'], 'omittedHostIds': []}},
        },
    }
    value.update(overrides)
    return value
