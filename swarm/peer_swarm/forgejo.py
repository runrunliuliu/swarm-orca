"""Minimal Forgejo/Gitea API client for the integrator's PR-merge path (issue #612, M3-ext).

The integrator never puts the write token in an environment variable or a journal record: the
pinned scheduler policy names a bearer *file*, `read_token_file` applies the same owner-only
rules `native.read_bearer` applies to the control-plane bearer, and the token travels only in
the `Authorization` header of these calls. Everything here is stdlib; tests drive it against a
real local HTTP server, never a live Forgejo.
"""

import json
import os
import re
import stat
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from .errors import refuse

REPOSITORY = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.-]*$")
API_URL = re.compile(r"^https?://[^\s]+$")
MAX_RESPONSE_BYTES = 8 << 20
DEFAULT_TIMEOUT = 30.0


class ForgejoError(Exception):
    """One failed API call: HTTP status when the server answered, None on transport errors."""

    def __init__(self, status, detail):
        super().__init__("forgejo api failed: %s" % (detail or status))
        self.status = status
        self.detail = detail


def read_token_file(path):
    """Read the integrator's Forgejo write token from its pinned file.

    Same boundary as `native.read_bearer`: a regular file owned by this uid, never
    group- or world-readable, never empty. The token is returned for the Authorization
    header only — it is never logged, journaled or placed in an environment variable.
    """
    target = Path(path)
    try:
        info = target.stat()
    except OSError:
        refuse("peer_integration_invalid", field="forgejo.bearerFile",
               reason="bearer_unreadable", path=str(target))
    if not target.is_file() or info.st_uid != os.getuid():
        refuse("peer_integration_invalid", field="forgejo.bearerFile",
               reason="bearer_must_be_owned_regular_file")
    if stat.S_IMODE(info.st_mode) & 0o077:
        refuse("peer_integration_invalid", field="forgejo.bearerFile",
               reason="bearer_must_not_be_group_or_world_readable")
    raw = target.read_bytes().strip()
    if not raw:
        refuse("peer_integration_invalid", field="forgejo.bearerFile",
               reason="bearer_empty")
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        refuse("peer_integration_invalid", field="forgejo.bearerFile",
               reason="bearer_not_utf8")


class ForgejoClient:
    """The three calls the integrator needs: list open PRs, read one PR, merge one PR.

    `api_url` is the Forgejo base URL (`http://host[:port]`); `/api/v1` is appended here so a
    deployment cannot accidentally point the client at a different API root by suffixing it.
    `merge_pull_request` always asks for a merge commit (`Do: "merge"`): that is the only style
    that keeps the source sha an ancestor of `main`, which is what the crash-idempotency
    reconcile (`merge-base --is-ancestor` / `Peer-Source-Sha` trailer) is built on.
    """

    def __init__(self, api_url, repository, token, *, timeout=DEFAULT_TIMEOUT):
        if not isinstance(api_url, str) or not API_URL.match(api_url.strip()):
            refuse("peer_integration_invalid", field="forgejo.apiUrl",
                   reason="http_url_required")
        if not isinstance(repository, str) or not REPOSITORY.match(repository):
            refuse("peer_integration_invalid", field="forgejo.repository",
                   reason="owner_repo_required")
        if not isinstance(token, str) or not token.strip():
            refuse("peer_integration_invalid", field="forgejo.bearerFile",
                   reason="bearer_empty")
        self.api_url = api_url.strip().rstrip("/")
        self.repository = repository
        self._token = token.strip()
        self._timeout = timeout
        self._base = "%s/api/v1/repos/%s" % (self.api_url,
                                             urllib.parse.quote(repository, safe="/"))

    def _request(self, method, path, body=None):
        data = None
        headers = {"Authorization": "token " + self._token,
                   "Accept": "application/json"}
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(self._base + path, data=data, method=method,
                                         headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=self._timeout) as response:
                payload = response.read(MAX_RESPONSE_BYTES + 1)
        except urllib.error.HTTPError as error:
            try:
                detail = error.read(4096).decode("utf-8", "replace").strip()[:300]
            except OSError:
                detail = ""
            raise ForgejoError(error.code, detail or "http_%d" % error.code)
        except (urllib.error.URLError, OSError) as error:
            raise ForgejoError(None, str(error)[:300])
        if len(payload) > MAX_RESPONSE_BYTES:
            raise ForgejoError(None, "response_too_large")
        if not payload:
            return None
        try:
            return json.loads(payload.decode("utf-8"))
        except ValueError:
            raise ForgejoError(None, "response_not_json")

    def list_open_pulls(self, *, page=1, limit=50):
        """One page of `state=open` pull requests, as the API's raw list."""
        result = self._request(
            "GET", "/pulls?state=open&limit=%d&page=%d" % (int(limit), int(page)))
        return result if isinstance(result, list) else []

    def get_pull(self, index):
        """One pull request by index, or None when the API answers 404."""
        try:
            return self._request("GET", "/pulls/%d" % int(index))
        except ForgejoError as error:
            if error.status == 404:
                return None
            raise

    # Issue #752: read endpoints the auto-evolve candidate pull needs. Gitea/
    # Forgejo treat issues and pulls as one index space (`/issues` lists both,
    # `/pulls` only PRs); the issue provider filters on `pull_request` presence.

    def list_issues(self, state="open", *, page=1, limit=50):
        """One page of `/issues` (issues + PRs), as the API's raw list."""
        result = self._request(
            "GET", "/issues?state=%s&limit=%d&page=%d&type=issues"
            % (urllib.parse.quote(state), int(limit), int(page)))
        return result if isinstance(result, list) else []

    def list_pulls(self, state="all", *, page=1, limit=50):
        """One page of `/pulls` in the given state, as the API's raw list."""
        result = self._request(
            "GET", "/pulls?state=%s&limit=%d&page=%d"
            % (urllib.parse.quote(state), int(limit), int(page)))
        return result if isinstance(result, list) else []

    def get_issue(self, number):
        """One issue by number, or None when the API answers 404."""
        try:
            return self._request("GET", "/issues/%d" % int(number))
        except ForgejoError as error:
            if error.status == 404:
                return None
            raise

    def list_issue_comments(self, number, *, page=1, limit=50):
        """One page of an issue's comments, as the API's raw list."""
        result = self._request(
            "GET", "/issues/%d/comments?limit=%d&page=%d"
            % (int(number), int(limit), int(page)))
        return result if isinstance(result, list) else []

    def list_labels(self, *, page=1, limit=50):
        """One page of repository labels, as the API's raw list."""
        result = self._request(
            "GET", "/labels?limit=%d&page=%d" % (int(limit), int(page)))
        return result if isinstance(result, list) else []

    def replace_issue_labels(self, number, label_ids):
        """Replace an issue's whole label set; returns the API payload."""
        return self._request(
            "PUT", "/issues/%d/labels" % int(number),
            {"labels": [int(label) for label in label_ids]})

    def merge_pull_request(self, index, *, head_sha, message):
        """Merge PR `index` only if its head is still `head_sha`; returns the API payload."""
        return self._request(
            "POST", "/pulls/%d/merge" % int(index),
            {"Do": "merge", "head_commit_id": head_sha,
             "merge_message_field": message})
