"""Provider-dispatched issue source for auto-evolve (issue #752).

``providerIdentity.provider`` selects the issue backend: ``github`` keeps the
existing Orca ``github.*`` RPC reads untouched; ``gitea`` (the Orca #721
contract: ``{provider, host, owner, repo}`` with ``host`` a bare hostname) talks
to a Forgejo/Gitea HTTP API through ``peer_swarm.forgejo``. The credential is
always a bearer *file* — the token never enters the authorization document,
the snapshot, the ledger or a log line.

Endpoint and credential are explicit per-authorization ``forgejo`` config:
``{apiUrl, repository, bearerFile, timeoutSeconds?}``. ``apiUrl`` is the
instance base URL (``http(s)://host[:port][/subpath]``); the API root is
``apiUrl + /api/v1`` and issue web URLs are ``apiUrl + /<owner>/<repo>/issues/N``.
"""
import urllib.parse
from pathlib import Path

import auto_evolve_plan as planner
from peer_swarm.forgejo import (
    ForgejoClient, ForgejoError, read_token_file)

PROVIDERS = frozenset({'github', 'gitea'})
FORGEJO_KEYS = frozenset({'apiUrl', 'repository', 'bearerFile', 'timeoutSeconds'})
# Auth and transport failures must block loudly (AC#3); only per-issue 404s and
# malformed payloads may degrade to an unverified probe.
BLOCKING_CODES = frozenset({'forgejo_api_auth', 'forgejo_api_unreachable'})
MAX_PAGES = 40
PAGE_LIMIT = 50


class IssueSourceError(Exception):
    """A stable-code refusal from the gitea issue source."""

    def __init__(self, code, detail=None):
        super().__init__(code if detail is None else '%s: %s' % (code, detail))
        self.code = code
        self.detail = detail


def _fail(code, detail=None):
    raise IssueSourceError(code, detail)


def identity(authorization):
    """The validated providerIdentity, or a stable-code refusal."""
    value = (authorization or {}).get('providerIdentity')
    if not isinstance(value, dict):
        _fail('authorization_provider_identity_required')
    result = {}
    for key in ('provider', 'host', 'owner', 'repo'):
        item = value.get(key)
        if not isinstance(item, str) or not item.strip():
            _fail('authorization_provider_identity_required', key)
        result[key] = item.strip()
    if result['provider'] not in PROVIDERS:
        _fail('authorization_provider_unsupported', result['provider'])
    return result


def provider(identity_value):
    return identity(identity_value)['provider']


def forgejo_settings(authorization, identity_value):
    """Validated ``forgejo`` endpoint block; required iff provider is gitea."""
    block = (authorization or {}).get('forgejo')
    if identity_value['provider'] != 'gitea':
        return None
    if not isinstance(block, dict):
        _fail('forgejo_config_required')
    unknown = set(block) - FORGEJO_KEYS
    if unknown:
        # bearerFile is the only credential shape; a plaintext token, password
        # or extra key is a config error, never silently dropped.
        _fail('forgejo_config_invalid', sorted(unknown))
    api_url = block.get('apiUrl')
    if not isinstance(api_url, str) or not api_url.strip():
        _fail('forgejo_config_invalid', 'apiUrl')
    parsed = urllib.parse.urlsplit(api_url.strip())
    if parsed.scheme not in ('http', 'https') or not parsed.hostname \
            or parsed.username or parsed.password:
        _fail('forgejo_config_invalid', 'apiUrl')
    if parsed.hostname.casefold() != identity_value['host'].casefold():
        _fail('forgejo_config_invalid', 'apiUrl_host_mismatch')
    expected_repo = '%s/%s' % (identity_value['owner'], identity_value['repo'])
    repository = block.get('repository')
    if not isinstance(repository, str) \
            or repository.strip().casefold() != expected_repo.casefold():
        _fail('forgejo_config_invalid', 'repository')
    bearer_file = block.get('bearerFile')
    if not isinstance(bearer_file, str) or not bearer_file.strip() \
            or not Path(bearer_file).is_absolute():
        _fail('forgejo_config_invalid', 'bearerFile')
    timeout = block.get('timeoutSeconds', 30.0)
    if not isinstance(timeout, (int, float)) or isinstance(timeout, bool) \
            or timeout <= 0:
        _fail('forgejo_config_invalid', 'timeoutSeconds')
    return {'apiUrl': api_url.strip().rstrip('/'),
            'repository': '%s/%s' % (identity_value['owner'],
                                     identity_value['repo']),
            'bearerFile': bearer_file.strip(),
            'timeoutSeconds': float(timeout)}


def build_client(settings):
    """One ForgejoClient; the token is read from its pinned file only."""
    token = read_token_file(settings['bearerFile'])
    return ForgejoClient(settings['apiUrl'], settings['repository'], token,
                         timeout=settings['timeoutSeconds'])


def _map_error(error):
    if error.status in (401, 403):
        return IssueSourceError('forgejo_api_auth', error.status)
    if error.status is None:
        return IssueSourceError('forgejo_api_unreachable', error.detail)
    return IssueSourceError('forgejo_api_refused', error.status)


def _call(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except ForgejoError as error:
        raise _map_error(error) from error


def _text(value):
    return value if isinstance(value, str) and value.strip() else None


def _labels(raw):
    names = []
    for label in raw.get('labels') or []:
        name = label.get('name') if isinstance(label, dict) else label
        if isinstance(name, str) and name.strip():
            names.append(name.strip())
    return names


def _assignees(raw):
    names = []
    for user in raw.get('assignees') or []:
        login = user.get('login') if isinstance(user, dict) else user
        if isinstance(login, str) and login.strip():
            names.append(login.strip())
    return names


def forgejo_settings_base(identity_value):
    """Web base URL for issue links; stored on the identity by the caller."""
    base = identity_value.get('_webBase')
    if isinstance(base, str) and base.strip():
        return base.strip().rstrip('/')
    host = identity_value['host']
    return 'https://%s' % host


def work_item_url(identity_value, api_url, number, kind='issues'):
    """The canonical web URL for one issue/PR under this deployment."""
    base = (api_url or '').rstrip('/') or forgejo_settings_base(identity_value)
    return '%s/%s/%s/%s/%d' % (base, identity_value['owner'],
                               identity_value['repo'], kind, number)


def normalize_issue(raw, identity_value, *, api_url=None):
    """Gitea issue object -> the github.workItem-shaped record plan.py consumes."""
    if not isinstance(raw, dict):
        _fail('forgejo_issue_malformed')
    number = raw.get('number')
    if type(number) is not int or number <= 0:
        _fail('forgejo_issue_malformed', 'number')
    state = _text(raw.get('state'))
    if state is None or state.casefold() not in ('open', 'closed'):
        _fail('forgejo_issue_malformed', 'state')
    return {
        'type': 'issue',
        'provider': 'gitea',
        'number': number,
        'title': _text(raw.get('title')) or '',
        'url': work_item_url(identity_value, api_url, number),
        'state': state.casefold(),
        'labels': _labels(raw),
        'assignees': _assignees(raw),
        'body': raw.get('body') if isinstance(raw.get('body'), str) else None,
        'createdAt': _text(raw.get('created_at')),
    }


def normalize_pull(raw, identity_value, *, api_url=None):
    """Gitea pull object -> pull-request record; body links via PR_REFERENCE."""
    if not isinstance(raw, dict):
        _fail('forgejo_pull_malformed')
    number = raw.get('number')
    if type(number) is not int or number <= 0:
        _fail('forgejo_pull_malformed', 'number')
    state = _text(raw.get('state'))
    if state is None or state.casefold() not in ('open', 'closed'):
        _fail('forgejo_pull_malformed', 'state')
    if raw.get('merged') is True:
        state = 'merged'
    head = raw.get('head') if isinstance(raw.get('head'), dict) else {}
    body = raw.get('body') if isinstance(raw.get('body'), str) else None
    linked = sorted({int(match.group(1))
                     for match in planner.PR_REFERENCE.finditer(body or '')})
    return {
        'type': 'pr',
        'provider': 'gitea',
        'number': number,
        'title': _text(raw.get('title')) or 'PR #%d' % number,
        'url': work_item_url(identity_value, api_url, number, kind='pulls'),
        'state': state.casefold(),
        'body': body,
        'headRefName': _text(head.get('ref')),
        'linkedIssues': linked,
    }


def normalize_details(raw_issue, comments, identity_value, *, api_url=None):
    """Issue + comment pages -> the github.workItemDetails-shaped record."""
    rows = []
    for comment in comments or []:
        if not isinstance(comment, dict):
            continue
        user = comment.get('user') if isinstance(comment.get('user'), dict) else {}
        rows.append({key: value for key, value in {
            'author': _text(user.get('login')),
            'body': comment.get('body') if isinstance(comment.get('body'), str)
                    else None,
            'createdAt': _text(comment.get('created_at')),
            'url': _text(comment.get('html_url')),
        }.items() if value is not None})
    return {
        'body': raw_issue.get('body') if isinstance(raw_issue.get('body'), str)
                else None,
        'comments': rows,
        'assignees': _assignees(raw_issue),
    }


class GiteaSource:
    """Bound issue/PR reader for one authorization's forgejo endpoint."""

    def __init__(self, authorization, identity_value, settings, client):
        self.authorization = authorization
        self.identity = identity_value
        self.settings = settings
        self.client = client
        self._api_url = settings['apiUrl']

    @classmethod
    def for_authorization(cls, authorization):
        identity_value = identity(authorization)
        if identity_value['provider'] != 'gitea':
            return None
        settings = forgejo_settings(authorization, identity_value)
        return cls(authorization, identity_value, settings,
                   build_client(settings))

    # -- listing ---------------------------------------------------------

    def list_items(self):
        """All open issues plus all open pulls, normalized.

        Returns ``(issues, pull_requests, issues_truncated,
        pulls_truncated)``. Both listings paginate to exhaustion (bounded by
        ``MAX_PAGES``); a bound hit marks the coverage truncated so the plan
        fails closed instead of presenting a prefix as the whole queue.
        Malformed rows are skipped; auth/transport errors propagate.
        """
        issues = []
        issues_truncated = False
        for page_no in range(1, MAX_PAGES + 1):
            raw = _call(self.client.list_issues, 'open', page=page_no,
                        limit=PAGE_LIMIT)
            if not raw:
                break
            for item in raw:
                if isinstance(item, dict) and item.get('pull_request'):
                    continue
                try:
                    issues.append(normalize_issue(item, self.identity,
                                                  api_url=self._api_url))
                except IssueSourceError:
                    continue
            if len(raw) < PAGE_LIMIT:
                break
            if page_no == MAX_PAGES:
                issues_truncated = True
        pulls = []
        pulls_truncated = False
        for page_no in range(1, MAX_PAGES + 1):
            raw = _call(self.client.list_pulls, 'open', page=page_no,
                        limit=PAGE_LIMIT)
            if not raw:
                break
            for item in raw:
                if not isinstance(item, dict):
                    continue
                try:
                    pulls.append(normalize_pull(item, self.identity,
                                                api_url=self._api_url))
                except IssueSourceError:
                    continue
            if len(raw) < PAGE_LIMIT:
                break
            if page_no == MAX_PAGES:
                pulls_truncated = True
        return issues, pulls, issues_truncated, pulls_truncated

    # -- per-item reads ---------------------------------------------------

    def issue_item(self, number):
        """Normalized issue work-item, or None on 404.

        ``ForgejoError`` is mapped to ``IssueSourceError`` here so callers
        (``auto_evolve_tick.check_candidate``) never see the raw client error:
        auth and transport failures carry the blocking codes, a missing issue
        is simply absent.
        """
        try:
            raw = self.client.get_issue(number)
        except ForgejoError as error:
            if error.status == 404:
                return None
            raise _map_error(error) from error
        if raw is None:
            return None
        return normalize_issue(raw, self.identity, api_url=self._api_url)

    def issue_details(self, number):
        """Details record, or None on 404; auth/transport errors propagate."""
        try:
            raw = self.client.get_issue(number)
        except ForgejoError as error:
            if error.status == 404:
                return None
            raise _map_error(error) from error
        if raw is None:
            return None
        comments = []
        for page_no in range(1, MAX_PAGES + 1):
            batch = _call(self.client.list_issue_comments, number,
                          page=page_no, limit=PAGE_LIMIT)
            if not batch:
                break
            comments.extend(batch)
            if len(batch) < PAGE_LIMIT:
                break
        return normalize_details(raw, comments, self.identity,
                                 api_url=self._api_url)

    def issue_state(self, number):
        """'open'/'closed' for a dependency probe; None on 404/malformed."""
        try:
            raw = self.client.get_issue(number)
        except ForgejoError as error:
            if error.status == 404:
                return None
            raise _map_error(error) from error
        if not isinstance(raw, dict):
            return None
        state = raw.get('state')
        if not isinstance(state, str):
            return None
        lowered = state.strip().casefold()
        return lowered if lowered in ('open', 'closed') else None

    def pull_state(self, number):
        """PR state record for ``_pr_record`` parity; None when unreadable."""
        try:
            raw = self.client.get_pull(number)
        except ForgejoError as error:
            if error.status == 404:
                return None
            raise _map_error(error) from error
        if not isinstance(raw, dict):
            return None
        try:
            pull = normalize_pull(raw, self.identity, api_url=self._api_url)
        except IssueSourceError:
            return None
        return {'title': pull['title'], 'url': pull['url'],
                'state': pull['state']}
