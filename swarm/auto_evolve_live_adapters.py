"""Live-runner external adapters for AE-13/AE-16 issue #339.

The runner never imports a model SDK or talks to GitHub directly. A reviewer
is a bounded subprocess that receives one JSON bundle on stdin and must answer
one JSON verdict on stdout; GitHub access is the injected ``gh`` CLI. Both are
controlled by explicit runtime configuration and are absent in dry-run mode.
"""

import json
import re
import subprocess
import tempfile
from pathlib import Path

import auto_evolve_issue_draft as draft
import auto_evolve_issue_review as review


class AdapterError(RuntimeError):
    """A subprocess adapter failed before producing a usable receipt."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'),
                      ensure_ascii=False, allow_nan=False)


class SubprocessReviewer:
    """One reviewer call = one bounded subprocess with a JSON contract."""

    def __init__(self, argv, *, timeout_seconds=30.0, name='subprocess-reviewer'):
        if not isinstance(argv, (list, tuple)) or not argv \
                or not all(isinstance(item, str) and item for item in argv):
            raise AdapterError('reviewer_command_invalid')
        self.argv = [str(item) for item in argv]
        self.timeout_seconds = float(timeout_seconds)
        self.name = name
        self.refs = set()

    def __call__(self, bundle):
        # Protocol digests are required. Paths, credentials and private
        # identifiers must never cross the subprocess boundary.
        if any(hit['pattern'] != 'long_hex' for hit in draft.scan_sensitive(bundle)):
            raise review.ReviewFailed('reviewer_sensitive_input')
        if 'evidence' in bundle:
            self.refs = {item['ref'] for item in bundle['evidence']}
        try:
            completed = subprocess.run(
                self.argv, input=_canonical(bundle), capture_output=True,
                text=True, timeout=self.timeout_seconds, check=False)
        except subprocess.TimeoutExpired as error:
            raise review.ReviewTimeout() from error
        except (OSError, ValueError) as error:
            raise review.ReviewFailed('reviewer_spawn_failed') from error
        if completed.returncode != 0:
            raise review.ReviewFailed('reviewer_exit_%d' % completed.returncode)
        try:
            value = json.loads(completed.stdout)
        except (TypeError, ValueError) as error:
            raise review.ReviewFailed('reviewer_output_invalid') from error
        try:
            verdict = review.validate_verdict(value)
            _canonical(verdict)
        except (TypeError, ValueError) as error:
            raise review.ReviewFailed('reviewer_output_invalid') from error
        if not set(verdict['evidenceRefs']).issubset(self.refs):
            raise review.ReviewFailed('reviewer_evidence_invalid')
        return verdict


def _label_names(value):
    names = []
    for item in value or []:
        if isinstance(item, str):
            names.append(item)
        elif isinstance(item, dict) and isinstance(item.get('name'), str):
            names.append(item['name'])
    return names


def _issue_receipt(value):
    if not isinstance(value, dict):
        raise AdapterError('receipt_malformed')
    number = value.get('number')
    if type(number) is not int or number <= 0:
        raise AdapterError('receipt_malformed')
    return {'number': number, 'url': value.get('url'),
            'labels': _label_names(value.get('labels')),
            'state': value.get('state'),
            'closedAt': value.get('closedAt'),
            'body': value.get('body')}


class GhCliAdapter:
    """Minimal ``gh`` adapter: marker lookup, create, then receipt read-back."""

    ISSUE_LIST_FIELDS = 'number,url,labels,body,state,closedAt'

    def __init__(self, repo, *, gh_argv=('gh',), timeout_seconds=30.0,
                 runner=None):
        if not isinstance(repo, str) or not re.fullmatch(
                r'[A-Za-z0-9-]+/[A-Za-z0-9_.-]+', repo):
            raise AdapterError('github_repo_invalid', repo)
        if not isinstance(gh_argv, (list, tuple)) or not gh_argv \
                or not all(isinstance(item, str) and item for item in gh_argv):
            raise AdapterError('github_command_invalid')
        self.repo = repo
        self.before_claim = None
        self.gh_argv = [str(item) for item in gh_argv]
        self.timeout_seconds = float(timeout_seconds)
        self.runner = runner or subprocess.run

    def _run(self, args, *, input_text=None):
        try:
            completed = self.runner(
                self.gh_argv + list(args), input=input_text,
                capture_output=True, text=True,
                timeout=self.timeout_seconds, check=False)
        except subprocess.TimeoutExpired as error:
            raise AdapterError('gh_timeout', ' '.join(args)) from error
        except OSError as error:
            raise AdapterError('gh_spawn_failed', type(error).__name__) from error
        if completed.returncode != 0:
            detail = (completed.stderr or completed.stdout or '').strip()
            raise AdapterError('gh_exit_%d' % completed.returncode,
                               detail[:200])
        return completed.stdout

    def _json(self, args, *, input_text=None):
        try:
            return json.loads(self._run(args, input_text=input_text))
        except ValueError as error:
            raise AdapterError('gh_output_invalid', ' '.join(args)) from error

    def find_by_marker(self, marker):
        """Read-only marker lookup across open and closed issues."""
        if not isinstance(marker, str) or not marker:
            raise AdapterError('marker_invalid')
        needle = '<!-- ae-fp:%s -->' % marker
        limit = 1000
        while True:
            rows = self._json(['issue', 'list', '--repo', self.repo,
                               '--state', 'all', '--limit', str(limit),
                               '--json', self.ISSUE_LIST_FIELDS])
            if not isinstance(rows, list):
                raise AdapterError('receipt_malformed')
            for row in rows:
                if not isinstance(row, dict) or 'body' not in row:
                    raise AdapterError('receipt_malformed')
                if needle in (row['body'] or ''):
                    receipt = _issue_receipt(row)
                    receipt.pop('body')
                    return receipt
            # gh paginates internally up to --limit. A full result does
            # not establish absence, especially for older closed issues.
            if len(rows) < limit:
                if self.before_claim:
                    self.before_claim(rows)
                return None
            limit *= 2

    def create_issue(self, payload):
        """Create one whitelisted payload, then read the issue back.

        Any failure before a verified receipt raises :class:`AdapterError`;
        the registry has already persisted ``submitted`` and will reconcile by
        marker instead of resending.
        """
        if not isinstance(payload, dict):
            raise AdapterError('payload_invalid')
        if payload.get('repo') != self.repo:
            raise AdapterError('payload_repo_mismatch', payload.get('repo'))
        title = payload.get('title')
        body = payload.get('body')
        if not isinstance(title, str) or not title.strip() \
                or not isinstance(body, str) or not body.strip():
            raise AdapterError('payload_invalid')
        labels = payload.get('labels') or []
        if not isinstance(labels, list) \
                or not all(isinstance(item, str) and item for item in labels):
            raise AdapterError('payload_invalid')
        marker = '<!-- ae-fp:%s -->' % payload.get('fingerprint')
        if not payload.get('fingerprint') or marker not in body:
            raise AdapterError('payload_marker_missing')
        handle = tempfile.NamedTemporaryFile(
            mode='w', encoding='utf-8', prefix='ae-live-', suffix='.md',
            delete=False)
        try:
            with handle:
                handle.write(body)
            args = ['issue', 'create', '--repo', self.repo,
                    '--title', title, '--body-file', handle.name]
            for label in labels:
                args.extend(['--label', label])
            output = self._run(args).strip()
        finally:
            Path(handle.name).unlink(missing_ok=True)
        match = re.search(r'/issues/(\d+)', output)
        if not match:
            raise AdapterError('create_receipt_unparsed', output[:200])
        number = int(match.group(1))
        receipt = self._json(['issue', 'view', str(number), '--repo', self.repo,
                              '--json', 'number,url,labels,state,body'])
        normalized = _issue_receipt(receipt)
        if normalized['number'] != number or marker not in (normalized['body'] or ''):
            raise AdapterError('receipt_mismatch')
        if normalized.get('url') is None:
            normalized['url'] = output
        return {'number': normalized['number'], 'url': normalized.get('url'),
                'labels': normalized.get('labels') or []}
