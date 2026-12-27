"""Public issue draft construction for AE-13.

A draft is built only from whitelisted public fields: title, impact,
sanitized reproduction steps, expected/actual behavior and acceptance
criteria. Private evidence references, review records, host names, private
paths, run/task identifiers and credentials never enter the payload — the
``evidence`` section of a draft is a private-side record, not issue text.
"""

import re

import auto_evolve_lifecycle as lifecycle

DRAFT_SCHEMA_VERSION = 1
PUBLIC_FIELDS = ('title', 'impact', 'reproSteps', 'expected', 'actual',
                 'acceptance')
BODY_SECTIONS = ('## Impact', '## Reproduction', '## Expected', '## Actual',
                 '## Acceptance')

# Patterns that must never reach a public issue. Matching is on the final
# payload text, after whitelist assembly — defense in depth, not the only
# gate (the whitelist already excludes private fields).
SENSITIVE_PATTERNS = (
    ('private_path', re.compile(r'/(?:Users|home|root|var/folders|tmp)/[^\s`\'")]+')),
    ('user_home', re.compile(r'~/(?:[^/\s`\'")]+/)*[^\s`\'")]+')),
    ('credential', re.compile(
        r'(?i)(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+')),
    ('private_id', re.compile(
        r'\b(?:ctx|task|dispatch|run|attempt|worktree|terminal|session)-[0-9a-f]{8,}\b')),
    ('long_hex', re.compile(r'\b[0-9a-f]{32,}\b')),
    ('email', re.compile(r'\b[\w.+-]+@[\w-]+\.[\w.]+\b')),
)


def require(condition, code, detail=None):
    if not condition:
        raise lifecycle.LifecycleError(code, detail)


def sanitize_text(text):
    """Replace sensitive spans with a fixed marker; never pass raw through."""
    require(isinstance(text, str), 'draft_text_required')
    cleaned = text
    for name, pattern in SENSITIVE_PATTERNS:
        cleaned = pattern.sub('<%s>' % name, cleaned)
    return cleaned


def scan_sensitive(payload):
    """Findings over the serialized public payload; empty list means clean."""
    import json
    blob = json.dumps(payload, sort_keys=True, ensure_ascii=False)
    findings = []
    for name, pattern in SENSITIVE_PATTERNS:
        for match in pattern.finditer(blob):
            findings.append({'pattern': name, 'excerpt': match.group(0)[:80]})
    return findings


def _lines(value, code):
    require(isinstance(value, list) and value
            and all(isinstance(item, str) and item.strip() for item in value),
            code)
    return [sanitize_text(item.strip()) for item in value]


def body_markdown(public):
    """The canonical markdown body derived only from ``publicPayload``.

    The digest covers this exact string; a scheduler-fault publish re-derives
    it at the gate so a swapped ``bodyMarkdown`` cannot ride a recomputed
    digest past review.
    """
    body = {
        'Impact': public['impact'],
        'Reproduction': '\n'.join('- %s' % step for step in public['reproSteps']),
        'Expected': public['expected'],
        'Actual': public['actual'],
        'Acceptance': '\n'.join('- %s' % item for item in public['acceptance']),
    }
    return '\n\n'.join('%s\n%s' % (section, body[section[3:]])
                        for section in BODY_SECTIONS)


def build_draft(group, *, revision=1, author='auto-evolve-ae13', kind='failure'):
    """One draft revision from an admitted cluster group.

    ``group`` is an admitted candidate group whose ``admission.admitted`` is
    true. ``kind`` selects the failure (AE-13),
    efficiency (AE-16) or scheduler-fault (#568) wording; the whitelist,
    digest and payload shape are identical. The draft records private
    evidence refs in
    ``privateEvidence`` — kept out of ``publicPayload`` by construction.
    """
    require(kind in ('failure', 'efficiency', 'scheduler_fault'),
            'draft_kind', kind)
    require(isinstance(group, dict), 'draft_group_required')
    admission = group.get('admission') or {}
    require(admission.get('admitted') is True, 'draft_not_admitted',
            admission.get('reasons'))
    mechanism = group.get('mechanism')
    require(isinstance(mechanism, str) and mechanism, 'draft_mechanism')
    candidates = group.get('candidates') or []
    require(candidates, 'draft_candidates_required')
    if kind == 'scheduler_fault':
        component = group.get('component') or group.get('location') or 'scheduler'
        stage = group.get('stage') or group.get('signature') or 'fault'
        public = {
            'title': group.get('title') or (
                'auto-evolve: scheduler fault in %s/%s'
                % (str(component).replace('_', ' '),
                   str(stage).replace('_', ' '))),
            'impact': group.get('impact') or (
                'The scheduler repeatedly hits the same fault: mechanism %s '
                'at %s. Impact persists across rounds and is not explained by '
                'a normal pause, permission or quota limit.'
                % (mechanism, component)),
            'reproSteps': _lines(
                group.get('reproSteps') or group.get('reproductionSteps')
                or ['Replay the trusted scheduler-fault detector against the '
                    'frozen baseline evidence and confirm the normal control '
                    'does not hit the same branch.'],
                'draft_repro_required'),
            'expected': group.get('expected') or (
                'The scheduler fault branch is not reached on the current '
                'baseline while the normal control still passes.'),
            'actual': group.get('actual') or (
                'The trusted detector replays the same scheduler fault on the '
                'current baseline (mechanism %s).' % mechanism),
            'acceptance': _lines(
                group.get('acceptance') or [
                    'A fix prevents the scheduler fault on the current baseline.',
                    'The normal control case still passes.',
                    'Independent review PASS is recorded for the fix head.'],
                'draft_acceptance_required'),
        }
    else:
        cases = sorted({c.get('case') or c.get('taskKey') or c.get('attemptId')
                        for c in candidates})
        if kind == 'efficiency':
            impact = ('Repeated avoidable overhead shares one verified mechanism: '
                      '%s. Observed across %d independent tasks.'
                      % (mechanism, admission.get('independentTasks', 0)))
            actual = ('Tasks spend avoidable effort on %s (mechanism %s).'
                      % (group.get('location') or 'unknown location', mechanism))
            expected = 'The affected step is not repeated without new evidence.'
            acceptance = [
                'The mechanism no longer produces the overhead on replay.',
                'Quality gates (acceptance, fixed tests, first-pass rate) do not '
                'regress.',
                'Measured before/after benefit is recorded, estimated vs. '
                'measured labelled.',
            ]
        else:
            impact = ('Repeated internal failures share one verified mechanism: '
                      '%s. Affected tasks: %d independent reproductions.'
                      % (mechanism, admission.get('independentTasks', 0)))
            actual = ('Tasks fail or stall at %s (mechanism %s).'
                      % (group.get('location') or 'unknown location', mechanism))
            expected = 'The affected step completes and its outcome is recorded.'
            acceptance = [
                'A fix prevents the mechanism on the current baseline.',
                'Regression replay of the sanitized cases no longer hits.',
                'Independent review PASS recorded for the fix head.',
            ]
        public = {
            'title': 'auto-evolve: %s detected across %d tasks'
                     % (mechanism.replace('_', ' '),
                        admission.get('independentTasks', 0)),
            'impact': impact,
            'reproSteps': _lines(
                ['Replay the sanitized trace fixture for case %s' % case
                 for case in cases] or ['see private evidence'],
                'draft_repro_required'),
            'expected': expected,
            'actual': actual,
            'acceptance': acceptance,
        }
    for field in PUBLIC_FIELDS:
        if isinstance(public[field], str):
            public[field] = sanitize_text(public[field])
    private_refs = sorted(
        {ref for c in candidates for ref in c.get('evidenceRefs', [])}
        | set(group.get('evidenceRefs') or []))
    draft = {
        'schemaVersion': DRAFT_SCHEMA_VERSION,
        'fingerprint': group.get('fingerprint'),
        'mechanism': mechanism,
        'location': group.get('location'),
        'revision': revision,
        'author': author,
        'publicPayload': public,
        'bodyMarkdown': body_markdown(public),
        'privateEvidence': private_refs,
        'labels': ['auto-discovered', 'needs-triage'],
    }
    # The digest covers everything that can reach the wire: public fields,
    # the markdown body and the label set. A PASS bound to this digest
    # therefore covers the exact bytes the publisher may send.
    draft['draftDigest'] = lifecycle.digest(lifecycle.canonical({
        'publicPayload': public, 'bodyMarkdown': draft['bodyMarkdown'],
        'labels': draft['labels'], 'fingerprint': draft['fingerprint'],
        'revision': revision}))
    return draft


def draft_digest_of(draft_document):
    """Recompute the digest from the document's own fields."""
    return lifecycle.digest(lifecycle.canonical({
        'publicPayload': draft_document.get('publicPayload'),
        'bodyMarkdown': draft_document.get('bodyMarkdown'),
        'labels': draft_document.get('labels'),
        'fingerprint': draft_document.get('fingerprint'),
        'revision': draft_document.get('revision')}))


def verify_draft(draft_document):
    """Refuse a draft whose recorded digest does not match its content —
    catches a body/label swap that left the digest field untouched."""
    require(isinstance(draft_document, dict), 'draft_required')
    require(draft_document.get('draftDigest') == draft_digest_of(draft_document),
            'draft_digest_mismatch')
    return True


def public_issue_payload(draft, *, repo, marker):
    """The exact whitelist payload handed to the GitHub adapter.

    ``marker`` is the fingerprint tag embedded as an HTML comment so a lost
    receipt can be reconciled by lookup instead of a blind resend.
    """
    require(isinstance(draft, dict), 'draft_required')
    payload = draft.get('publicPayload') or {}
    require(set(payload) <= set(PUBLIC_FIELDS), 'draft_payload_fields')
    body = draft.get('bodyMarkdown')
    require(isinstance(body, str) and body.strip(), 'draft_body_required')
    # Scan before the fingerprint marker is appended: the marker is a sha256
    # digest (public-safe by construction) and would trip the long-hex rule.
    findings = scan_sensitive({'title': payload.get('title'), 'body': body})
    require(not findings, 'draft_sensitive_content', findings)
    return {'repo': repo, 'title': payload['title'],
            'body': body + '\n\n<!-- ae-fp:%s -->' % marker,
            'labels': list(draft.get('labels') or []),
            'fingerprint': marker}
