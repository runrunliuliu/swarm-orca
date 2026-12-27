"""Safe automatic issue publication for AE-13/AE-16/#568.

The publisher is the only component allowed to talk to the GitHub adapter,
and even it is offline-by-default: the adapter is injected, so tests and
replay use a fake and nothing here enables real publication by itself.

Before any create call, *all* of these must hold inside the registry's
exclusive claim:

* the candidate passed cluster admission (>=2 independent confirmed-failure
  tasks reproducing on the current baseline);
* a review session recorded ``PASS`` bound to this exact draft digest,
  evidence version and baseline;
* the auto-issue authorization is enabled, unexpired, aimed at this repo,
  and not paused;
* the shared daily cap (one counter for failure + efficiency + scheduler
  analyzers) still has room — reserved atomically before the external call.

After the claim, the intent and payload digest are durable *before* the
adapter runs. A timeout or lost receipt marks ``receipt_unknown`` and the
next run reconciles by marker lookup — never a blind resend. Every created
issue carries ``auto-discovered`` + ``needs-triage``; when the label write
fails the record still blocks auto-start through
:func:`auto_start_allowed`, which requires an explicit triage record.
Derived-task failures only attach to the original candidate and can never
spawn a recursive issue.
"""

import time
from pathlib import Path

import auto_evolve_issue_draft as draft
import auto_evolve_issue_registry as registry
import auto_evolve_lifecycle as lifecycle
import auto_evolve_recovery as recovery

PUBLISH_SCHEMA_VERSION = 1
AUTO_LABELS = ('auto-discovered', 'needs-triage')
TRIAGE_STATES = frozenset({'untriaged', 'triaged', 'rejected'})
AUTO_DISCOVERED_LABEL = 'auto-discovered'
TRIAGE_LABEL = 'triaged'
AEFP_MARKER = '<!-- ae-fp:'

_REPO_PREFIXES = (
    'https://github.com/', 'http://github.com/', 'git@github.com:',
    'ssh://git@github.com/', 'github.com/', 'github:',
)


def repo_identity(value):
    """Canonical ``owner/repo`` identity, or ``None`` when unparseable.

    Case, a ``.git`` suffix and the common GitHub URL/SSH prefixes do not
    change identity; anything that is not ``owner/repo`` stays verbatim so a
    non-GitHub target is still comparable but never silently rewritten.
    """
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip().lower()
    for prefix in _REPO_PREFIXES:
        if text.startswith(prefix):
            text = text[len(prefix):]
            break
    if text.endswith('.git'):
        text = text[:-4]
    text = text.strip('/').strip()
    if not text:
        return None
    if text.count('/') == 1:
        owner, name = text.split('/', 1)
        if owner and name:
            return '%s/%s' % (owner, name)
    return text


class PublishRefused(Exception):
    """A pre-flight check failed; ``code`` is the stable refusal name."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise PublishRefused(code, detail)


def normalize_authorization(value, *, now=None):
    """The operator-granted auto-issue authorization; absent means disabled."""
    now = lifecycle.now_ms() if now is None else int(now)
    if value is None:
        return {'enabled': False, 'reason': 'authorization_missing'}
    require(isinstance(value, dict), 'authorization_invalid')
    repo = value.get('repo')
    require(isinstance(repo, str) and repo.strip(), 'authorization_repo')
    expires = value.get('expiresAt')
    require(isinstance(expires, (int, float)) and not isinstance(expires, bool),
            'authorization_expiry')
    cap = value.get('dailyCap')
    require(type(cap) is int and 0 <= cap <= 1000, 'authorization_cap')
    return {'enabled': value.get('enabled') is True
            and not value.get('paused', False)
            and expires > now and cap > 0,
            'repo': repo, 'expiresAt': expires, 'dailyCap': cap,
            'paused': value.get('paused', False),
            'enabledFlag': value.get('enabled') is True,
            'expired': expires <= now, 'reason': None}


def check_pass_record(pass_record, *, draft_digest, evidence_version,
                      baseline_sha):
    """A PASS is valid only for the exact versions it reviewed."""
    require(isinstance(pass_record, dict)
            and pass_record.get('verdict') == 'PASS', 'review_pass_required')
    require(pass_record.get('draftDigest') == draft_digest,
            'pass_draft_mismatch')
    require(pass_record.get('evidenceVersion') == evidence_version,
            'pass_evidence_mismatch')
    require(pass_record.get('baselineSha') == baseline_sha,
            'pass_baseline_mismatch')
    return True


def issue_is_auto_discovered(issue):
    """Auto-discovered detection that survives label-write failure: the
    ``ae-fp`` body marker is written into every published payload, so a
    missing ``auto-discovered`` label cannot smuggle the issue into the
    auto-start queue."""
    labels = {str(label).casefold() for label in (issue.get('labels') or [])}
    if AUTO_DISCOVERED_LABEL in labels:
        return True
    return AEFP_MARKER in (issue.get('body') or '')


def triage_state_for_issue(issue):
    """Only an explicit ``triaged`` label counts; ``needs-triage`` absence
    alone is not proof of review."""
    labels = {str(label).casefold() for label in (issue.get('labels') or [])}
    return 'triaged' if TRIAGE_LABEL in labels else 'untriaged'


def auto_start_allowed(issue_record, triage_state):
    """Scheduler-entry guard: an auto-discovered issue never auto-starts
    until explicitly triaged — independent of whether labels were written."""
    require(isinstance(issue_record, dict), 'issue_record_required')
    require(triage_state in TRIAGE_STATES, 'triage_state', triage_state)
    return triage_state == 'triaged'


def is_recursive_candidate(candidate):
    """Derived work from an auto-discovered issue may only link back."""
    return (candidate.get('origin') == 'auto_discovered_issue'
            or candidate.get('sourceIssueAutoDiscovered') is True)


class Publisher:
    """One publish pipeline; the adapter is always injected."""

    def __init__(self, state_dir, *, registry_store=None, clock=None,
                 efficiency_gate=None, scheduler_fault_gate=None):
        self.state_dir = Path(state_dir)
        require(self.state_dir.is_absolute(), 'absolute_state_dir_required')
        self.clock = clock or lifecycle.now_ms
        self.registry = registry_store or registry.IssueRegistry(
            state_dir, clock=self.clock)
        # AE-16: an efficiency-kind publish must recompute the policy-bound
        # gates (strategy version, net benefit, quality plan) at this entry —
        # a caller-supplied ``admission.admitted`` is never sufficient. The
        # verifier is injected by the efficiency layer so this module keeps
        # no dependency on it; without one, efficiency publishes are refused.
        self.efficiency_gate = efficiency_gate
        # #568: scheduler faults get the same treatment — the injected gate
        # recomputes detector/replay/exclusion/repo evidence at the real entry.
        self.scheduler_fault_gate = scheduler_fault_gate

    def _existing_coverage(self, adapter, fingerprint):
        """A prior issue (any state) covering this fingerprint → no new one."""
        receipt = adapter.find_by_marker(fingerprint)
        return receipt

    def publish(self, *, candidate, draft_document, pass_record,
                authorization, adapter, evidence_version, baseline_sha,
                kind='failure'):
        """Run the whole gate; returns a receipt or raises PublishRefused.

        ``adapter`` must provide ``find_by_marker(marker)``,
        ``create_issue(payload)`` and ``add_labels`` semantics inside
        ``create_issue``'s receipt (``labels`` applied list).
        """
        layer_state = recovery.layer_stop_state(
            self.state_dir, 'auto_publish')
        require(not layer_state.get('stopped'), 'layer_stopped', layer_state)
        # --- candidate admission -------------------------------------
        admission = candidate.get('admission') or {}
        require(admission.get('admitted') is True, 'candidate_not_admitted',
                admission.get('reasons'))
        require(not is_recursive_candidate(candidate), 'recursive_candidate')
        fingerprint = candidate.get('fingerprint')
        require(isinstance(fingerprint, str) and fingerprint,
                'fingerprint_required')
        require(kind in registry.KINDS, 'intent_kind', kind)
        # A candidate's declared kind(s) must agree with the publish kind.
        # Otherwise a caller can omit ``kind`` (defaulting to 'failure') for an
        # efficiency candidate and skip the efficiency gate entirely.
        declared = set()
        if isinstance(candidate.get('kind'), str) and candidate.get('kind'):
            declared.add(candidate.get('kind'))
        for nested_key in ('candidates', 'group'):
            nested = candidate.get(nested_key)
            items = nested.get('candidates') if isinstance(nested, dict) \
                else nested
            if isinstance(items, list):
                for item in items:
                    if isinstance(item, dict) \
                            and isinstance(item.get('kind'), str) \
                            and item.get('kind'):
                        declared.add(item.get('kind'))
        require(not declared or declared == {kind}, 'intent_kind_mismatch',
                (kind, sorted(declared)))
        # Root cause must be established; 'unclassified'/empty mechanism is a
        # pause, not a publish.
        mechanism = candidate.get('mechanism')
        require(isinstance(mechanism, str) and mechanism.strip()
                and mechanism != 'unclassified', 'root_cause_unknown')

        # Efficiency publishes re-run the policy-bound gates here, at the
        # real entry: strategy version, recomputed net benefit and the
        # quality-risk verification plan. ``admission.admitted`` alone —
        # including a hand-built True — never reaches the adapter.
        if kind == 'efficiency':
            require(callable(self.efficiency_gate),
                    'efficiency_gate_unavailable')
            gate = self.efficiency_gate(
                candidate=candidate, draft_document=draft_document,
                pass_record=pass_record, evidence_version=evidence_version,
                baseline_sha=baseline_sha)
            require(isinstance(gate, dict)
                    and gate.get('publishable') is True,
                    'efficiency_gate_refused',
                    (gate or {}).get('reasons') if isinstance(gate, dict)
                    else gate)

        # Scheduler faults (#568) recompute their own evidence chain at the
        # same entry: trusted detector, isolated baseline replay + control,
        # exclusion of pause/permission/quota, repo scope and review binding.
        if kind == 'scheduler_fault':
            require(callable(self.scheduler_fault_gate),
                    'scheduler_fault_gate_unavailable')
            gate = self.scheduler_fault_gate(
                candidate=candidate, draft_document=draft_document,
                pass_record=pass_record, evidence_version=evidence_version,
                baseline_sha=baseline_sha, authorization=authorization,
                review_store_dir=self.state_dir)
            require(isinstance(gate, dict)
                    and gate.get('publishable') is True,
                    'scheduler_fault_gate_refused',
                    (gate or {}).get('reasons') if isinstance(gate, dict)
                    else gate)

        # --- draft integrity: digest must cover the exact outbound bytes ---
        # A PASS binds draftDigest; recomputing it over the document's own
        # fields catches a body/label swap that left the digest untouched.
        try:
            draft.verify_draft(draft_document)
        except lifecycle.LifecycleError as error:
            raise PublishRefused(error.code, error.detail)
        require(draft_document.get('fingerprint') == fingerprint,
                'draft_fingerprint_mismatch')

        # --- review PASS bound to exact versions ----------------------
        check_pass_record(pass_record,
                          draft_digest=draft_document.get('draftDigest'),
                          evidence_version=evidence_version,
                          baseline_sha=baseline_sha)

        # --- authorization ---------------------------------------------
        # The live-config type switches travel with the authorization dict so
        # the execution side enforces them on every publish path (#341).
        kinds = authorization.get('kinds') if isinstance(authorization, dict) \
            else None
        if kind == 'scheduler_fault':
            # Opt-in means explicit: a present authorization without a
            # scheduler_fault switch is a refusal, never an inheritance. An
            # absent authorization still falls through to authorization_disabled.
            if isinstance(authorization, dict):
                require(isinstance(kinds, dict) and kinds.get(kind) is True,
                        'kind_disabled', kind)
        elif isinstance(kinds, dict):
            require(kinds.get(kind) is True, 'kind_disabled', kind)
        auth = normalize_authorization(authorization, now=self.clock())
        require(auth['enabled'], 'authorization_disabled', auth.get('reason'))
        # A candidate that declares a repo must match the authorization's;
        # an undeclared one (``repo`` absent/None) inherits the authorized
        # repo. Identity, not the raw string, is compared so URL/case
        # variants cannot fork a repo. A present-but-malformed repo — or an
        # authorization whose repo cannot be resolved to an identity — is a
        # refusal, never an inheritance.
        raw_repo = candidate.get('repo')
        candidate_repo = repo_identity(raw_repo)
        auth_repo = repo_identity(auth.get('repo'))
        require(auth_repo is not None, 'authorization_repo_mismatch')
        if raw_repo is not None:
            require(candidate_repo is not None
                    and candidate_repo == auth_repo,
                    'authorization_repo_mismatch')

        # --- payload whitelist + sensitive scan ------------------------
        try:
            payload = draft.public_issue_payload(
                draft_document, repo=auth['repo'], marker=fingerprint)
        except lifecycle.LifecycleError as error:
            raise PublishRefused(error.code, error.detail)
        # Labels are fixed by policy, not by the draft: auto-discovered +
        # needs-triage, always.
        payload['labels'] = list(AUTO_LABELS)
        require(('<!-- ae-fp:%s -->' % fingerprint) in payload['body'],
                'payload_marker_missing')

        # --- dedup vs GitHub (open and closed) --------------------------
        existing = self._existing_coverage(adapter, fingerprint)
        if existing:
            self.registry.attach_evidence(
                fingerprint, kind, draft_document.get('privateEvidence'),
                mechanism=mechanism, location=candidate.get('location'),
                signature=candidate.get('signature'),
                issue_number=existing.get('number'),
                issue_url=existing.get('url'), at=self.clock())
            return {'action': 'exists', 'issueNumber': existing.get('number'),
                    'issueUrl': existing.get('url'), 'fingerprint': fingerprint}

        # --- shared claim: dedup + daily cap, one transaction -----------
        claim = self.registry.claim(
            fingerprint, kind=kind, mechanism=mechanism,
            location=candidate.get('location'),
            signature=candidate.get('signature'),
            draft_digest=draft_document['draftDigest'],
            payload_digest=lifecycle.digest(lifecycle.canonical(payload)),
            marker=fingerprint,
            daily_cap=auth['dailyCap'],
            evidence_refs=draft_document.get('privateEvidence'),
            at=self.clock())
        if claim['action'] == 'exists':
            return {'action': 'exists', 'issueNumber': claim['issueNumber'],
                    'issueUrl': claim['issueUrl'], 'fingerprint': fingerprint}
        if claim['action'] == 'in_flight':
            return {'action': 'in_flight', 'intentId': claim['intentId'],
                    'kind': claim['kind'], 'fingerprint': fingerprint}
        if claim['action'] == 'cap_reached':
            raise PublishRefused('daily_cap_reached', claim)
        intent_id = claim['intentId']

        # Mark the intent submitted *before* the external call: once the
        # adapter may have seen the payload, no other analyzer may supersede
        # it. A claim that lost the race to a supersede must not send.
        if not self.registry.mark_submitted(intent_id):
            return {'action': 'in_flight', 'intentId': intent_id,
                    'fingerprint': fingerprint}

        # --- external call; receipt uncertainty is reconciled, not resent -
        try:
            receipt = adapter.create_issue(payload)
        except Exception as error:
            self.registry.mark_receipt_unknown(
                intent_id, 'create_error:%s' % type(error).__name__)
            return {'action': 'receipt_unknown', 'intentId': intent_id,
                    'fingerprint': fingerprint}
        if (not isinstance(receipt, dict)
                or type(receipt.get('number')) is not int
                or receipt['number'] <= 0):
            self.registry.mark_receipt_unknown(intent_id, 'receipt_malformed')
            return {'action': 'receipt_unknown', 'intentId': intent_id,
                    'fingerprint': fingerprint}
        labels = receipt.get('labels') or []
        missing = [label for label in AUTO_LABELS if label not in labels]
        self.registry.record_receipt(intent_id, receipt)
        return {'action': 'published', 'intentId': intent_id,
                'issueNumber': receipt['number'], 'issueUrl': receipt.get('url'),
                'fingerprint': fingerprint,
                'labelsApplied': labels, 'labelsMissing': missing,
                'autoStartAllowed': False,
                'triageRequired': True}

    def reconcile(self, adapter_find):
        return self.registry.reconcile(adapter_find)


def scheduler_exclusion(issue_record, triage_state):
    """The single predicate a scheduler must consult before auto-starting an
    auto-discovered issue. Label write failure cannot bypass it."""
    return not auto_start_allowed(issue_record, triage_state)
