"""GitHub pull-request client for the Merge Train (issue #747).

The client shells out to the host's `gh` CLI so it reuses the operator's
existing GitHub authentication — no token file, no credential in argv/env
beyond `GH_PROMPT_DISABLED=1`. Responses are normalized to the same pull shape
`ForgejoClient` returns (`number` becomes `index`, `merged` is always a bool)
so `merge_train.py` can treat providers interchangeably.
"""

import json
import os
import re
import subprocess
import urllib.parse

from .errors import refuse
from .forgejo import DEFAULT_TIMEOUT, MAX_RESPONSE_BYTES, REPOSITORY
from .pr_api import PrApiError

_HTTP_STATUS = re.compile(r"HTTP\s+(\d{3})", re.IGNORECASE)


class GitHubError(PrApiError):
    """One failed `gh api` call: HTTP status when GitHub answered, None otherwise."""

    def __init__(self, status, detail):
        super().__init__(status, detail, provider="github")


def _text(value):
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    return str(value)


def _http_status(*texts):
    for text in texts:
        match = _HTTP_STATUS.search(text or "")
        if match:
            return int(match.group(1))
    return None


def _error_detail(*texts):
    for text in texts:
        raw = (text or "").strip()
        if not raw:
            continue
        try:
            payload = json.loads(raw)
        except ValueError:
            payload = None
        if isinstance(payload, dict) and isinstance(payload.get("message"), str):
            return payload["message"].strip()[:300]
        return raw[:300]
    return ""


def _default_runner(argv, *, env, timeout):
    return subprocess.run(argv, env=env, timeout=timeout,
                          capture_output=True, text=True)


class GitHubPrClient:
    """The three PR calls Merge Train needs, through `gh api`.

    `merge_pull_request` always asks for a merge commit (`merge_method=merge`)
    and passes the caller's message as `commit_title` + `commit_message`, which
    is where the `Peer-Source-Sha` trailer survives into the merge commit.
    """

    def __init__(self, repository, *, gh="gh", timeout=DEFAULT_TIMEOUT,
                 runner=None):
        if not isinstance(repository, str) or not REPOSITORY.match(repository):
            refuse("peer_integration_invalid", field="integration.github.repository",
                   reason="owner_repo_required")
        self.repository = repository
        self._gh = gh
        self._timeout = timeout
        self._runner = runner or _default_runner
        self._repo = urllib.parse.quote(repository, safe="/")

    def _run(self, args):
        env = dict(os.environ)
        env["GH_PROMPT_DISABLED"] = "1"
        argv = [self._gh, "api", *args]
        try:
            completed = self._runner(argv, env=env, timeout=self._timeout)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise GitHubError(None, str(error)[:300])
        stdout = _text(getattr(completed, "stdout", ""))
        stderr = _text(getattr(completed, "stderr", ""))
        returncode = getattr(completed, "returncode", 1)
        if returncode != 0:
            raise GitHubError(_http_status(stderr, stdout),
                              _error_detail(stderr, stdout) or "gh_failed")
        if not stdout.strip():
            return None
        if len(stdout.encode("utf-8", "replace")) > MAX_RESPONSE_BYTES:
            raise GitHubError(None, "response_too_large")
        try:
            return json.loads(stdout)
        except ValueError:
            raise GitHubError(None, "response_not_json")

    def _api(self, method, endpoint, fields=None):
        args = [endpoint, "--method", method]
        for key, value in (fields or {}).items():
            args += ["-f", "%s=%s" % (key, value)]
        return self._run(args)

    @staticmethod
    def _normalize_pull(pull):
        if not isinstance(pull, dict):
            return pull
        normalized = dict(pull)
        number = normalized.get("number")
        if isinstance(number, int) and not isinstance(number, bool):
            normalized.setdefault("index", number)
        if not isinstance(normalized.get("merged"), bool):
            normalized["merged"] = normalized.get("merged_at") is not None
        return normalized

    def list_open_pulls(self, *, page=1, limit=50):
        """One page of open pull requests, normalized to the Forgejo pull shape."""
        result = self._api(
            "GET",
            "/repos/%s/pulls?state=open&per_page=%d&page=%d"
            % (self._repo, int(limit), int(page)))
        if not isinstance(result, list):
            return []
        return [self._normalize_pull(pull) for pull in result]

    def get_pull(self, index):
        """One pull request by number, or None when `gh api` answers 404."""
        try:
            return self._normalize_pull(
                self._api("GET", "/repos/%s/pulls/%d" % (self._repo, int(index))))
        except GitHubError as error:
            if error.status == 404:
                return None
            raise

    def merge_pull_request(self, index, *, head_sha, message):
        """Merge PR `index` only if its head is still `head_sha`."""
        lines = (message or "").splitlines()
        title = lines[0].strip() if lines and lines[0].strip() \
            else "Peer Swarm merge train merge"
        body = "\n".join(lines[1:]).strip()
        fields = {"merge_method": "merge", "sha": head_sha,
                  "commit_title": title}
        if body:
            fields["commit_message"] = body
        return self._api(
            "PUT", "/repos/%s/pulls/%d/merge" % (self._repo, int(index)),
            fields)
