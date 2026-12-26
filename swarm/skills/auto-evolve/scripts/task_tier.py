#!/usr/bin/env python3
"""Issue task-tier classification and ``task-tier:*`` label plumbing (issue #260).

Quota Routing already accepts ``light / standard / heavy``; this module is the
single reusable piece that decides which tier an issue dispatch runs under:

* ``classification_prompt`` renders the shared classifier prompt and its
  structured-output contract for whichever agent performs the judgment;
* ``parse_verdict`` validates that structured output — an invalid verdict is a
  classifier *failure* (retryable), ``insufficient`` is missing information,
  never conflated;
* ``resolve_tier`` applies the dispatch rule: a unique effective
  ``task-tier:<tier>`` label wins; missing, conflicting or invalid tier labels
  — or an explicitly changed dispatch scope — fall back to a fresh verdict,
  then to ``standard``. Every decision records where the tier came from;
* ``label_plan`` / ``apply_labels`` are the one write path for Phase 2: they
  only ever add/remove ``task-tier:*`` labels, preserve every other label,
  no-op when the tier is already unique and correct, and read the issue back
  after writing.

The module is standard-library only and performs no model calls: classification
itself is done by the agent that owns the dispatch or labeling step, using the
prompt and verdict schema here.
"""
import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

sys.dont_write_bytecode = True

TIERS = ('light', 'standard', 'heavy')
DEFAULT_TIER = 'standard'
TIER_LABEL_PREFIX = 'task-tier:'
# Where a dispatch tier came from: the issue's own label, a fresh
# classification for this dispatch (temporary scope included), the
# goals.judge relevance cache hint (#528), or the documented fallback.
# `manual` is the operator override accepted by rpc.py.
SOURCES = ('label', 'reclassify', 'judge', 'default', 'manual')

# The one place the three tier meanings are written down; the standalone
# classifier schema and the goals.judge relevance prompt both embed this text.
TIER_MEANINGS = (
    'Tier meanings: light = small, single-surface change with clear acceptance;\n'
    'standard = ordinary feature/fix touching one environment; heavy = broad\n'
    'scope, cross-environment impact (e.g. local + SSH + WSL), migration or\n'
    'protocol work, or acceptance that needs extended verification.'
)

VERDICT_SCHEMA = (
    'Reply with exactly one JSON object and nothing else:\n'
    '{"tier": "light" | "standard" | "heavy", "reason": "<one short sentence>"}\n'
    'or, when the material cannot support a tier:\n'
    '{"insufficient": true, "reason": "<what is missing>"}\n'
    + TIER_MEANINGS
)

CLASSIFICATION_PROMPT_TEMPLATE = """\
Classify the implementation difficulty of this GitHub issue for agent dispatch.

Issue #{number}: {title}

Body:
{body}

Dispatch scope: {scope}
Acceptance criteria: {acceptance}
Cross-environment impact: {cross_env}

{schema}
"""


class TierError(Exception):
    """Malformed input or verdict; ``code`` is the stable refusal name."""

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else '%s: %s' % (code, detail))


def require(condition, code, detail=None):
    if not condition:
        raise TierError(code, detail)


def _nonempty(value):
    return isinstance(value, str) and value.strip()


def classification_input(issue, *, scope=None):
    """The canonical classifier input for one issue record.

    Only fields that can change the tier belong here; labels, comments and
    metadata do not. `scope` is the dispatch-time scope override — a temporary
    scope participates in this dispatch's classification input but never
    rewrites the issue's stored tier.
    """
    require(isinstance(issue, dict), 'issue_object_required')
    return {
        'title': issue.get('title') or '',
        'body': issue.get('body') or '',
        'scope': scope or '',
        'acceptance': issue.get('acceptance') or '',
        'crossEnvImpact': issue.get('crossEnvImpact') or '',
    }


def classification_digest(issue, *, scope=None):
    """sha256 over the canonical classification input.

    Comparing digests is how a stored verdict is proven to still describe the
    issue it was made for; a changed body or dispatch scope changes the digest.
    """
    canonical = json.dumps(classification_input(issue, scope=scope),
                           ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    return hashlib.sha256(canonical.encode('utf-8')).hexdigest()


def classification_prompt(issue, *, scope=None):
    """Render the reusable classifier prompt for one issue record."""
    material = classification_input(issue, scope=scope)
    scope_text = material['scope'] or '(issue body only)'
    acceptance = material['acceptance'] or '(see body)'
    cross_env = material['crossEnvImpact'] or '(see body)'
    return CLASSIFICATION_PROMPT_TEMPLATE.format(
        number=issue.get('number', '?'), title=material['title'] or '(untitled)',
        body=material['body'] or '(no body)', scope=scope_text,
        acceptance=acceptance, cross_env=cross_env, schema=VERDICT_SCHEMA)


def _extract_json(text):
    """First JSON object in agent output; fenced blocks are tolerated."""
    fenced = re.search(r'```(?:json)?\s*(\{.*?\})\s*```', text, re.DOTALL)
    candidate = fenced.group(1) if fenced else text
    start = candidate.find('{')
    if start < 0:
        raise TierError('invalid_verdict', 'no_json_object')
    try:
        return json.loads(candidate[start:])
    except ValueError:
        # Trailing prose after the object is common; retry on the balanced span.
        depth = 0
        for index in range(start, len(candidate)):
            char = candidate[index]
            if char == '{':
                depth += 1
            elif char == '}':
                depth -= 1
                if depth == 0:
                    try:
                        return json.loads(candidate[start:index + 1])
                    except ValueError as error:
                        raise TierError('invalid_verdict', 'unparseable_json') from error
        raise TierError('invalid_verdict', 'unbalanced_json')


def parse_verdict(value):
    """Validate one classifier verdict.

    Returns ``{'status': 'classified', 'tier', 'reason'}`` or
    ``{'status': 'insufficient', 'reason'}``. Anything else — bad JSON, unknown
    tier, contradictory fields — raises ``TierError('invalid_verdict')`` so the
    caller can retry instead of silently degrading.
    """
    if isinstance(value, str):
        require(value.strip(), 'invalid_verdict', 'empty_output')
        try:
            value = _extract_json(value)
        except TierError:
            raise
        except (ValueError, TypeError) as error:
            raise TierError('invalid_verdict', 'unparseable_json') from error
    require(isinstance(value, dict), 'invalid_verdict', 'verdict_not_object')
    reason = value.get('reason')
    require(reason is None or isinstance(reason, str), 'invalid_verdict', 'reason_not_string')
    reason = (reason or '').strip()
    insufficient = value.get('insufficient') is True
    tier = value.get('tier')
    if insufficient:
        require(tier is None, 'invalid_verdict', 'insufficient_with_tier')
        return {'status': 'insufficient', 'reason': reason or 'insufficient_info'}
    require(isinstance(tier, str) and tier.strip().lower() in TIERS,
            'invalid_verdict', 'unknown_tier')
    normalized = tier.strip().lower()
    require(not value.get('insufficient'), 'invalid_verdict', 'conflicting_verdict')
    return {'status': 'classified', 'tier': normalized, 'reason': reason}


def tier_labels(labels):
    """Split issue labels into (valid tiers, invalid tier-label names).

    Only ``task-tier:<tier>`` with a known tier counts as valid; every other
    ``task-tier:*`` label — unknown tier, empty suffix, bare prefix — is
    invalid and makes the label set conflicting rather than usable.
    """
    valid = set()
    invalid = []
    for label in labels or []:
        if not isinstance(label, str):
            continue
        if not label.startswith(TIER_LABEL_PREFIX):
            continue
        suffix = label[len(TIER_LABEL_PREFIX):].strip().lower()
        if suffix in TIERS:
            valid.add(suffix)
        else:
            invalid.append(label)
    return valid, invalid


def resolve_tier(labels, *, verdict=None, scope_changed=False):
    """Resolve the effective dispatch tier and record where it came from.

    A unique valid ``task-tier:*`` label is authoritative unless the dispatch
    scope explicitly changed. Otherwise a supplied verdict (already parsed or
    raw classifier output) is used; ``insufficient`` and absent verdicts fall
    back to ``standard``. The decision always names its ``source``.
    """
    valid, invalid = tier_labels(labels)
    decision = {
        'tier': DEFAULT_TIER,
        'source': 'default',
        'labelTiers': sorted(valid),
        'invalidTierLabels': sorted(invalid),
        'conflict': len(valid) > 1 or bool(invalid),
        'reason': None,
    }
    if not scope_changed and len(valid) == 1 and not invalid:
        decision.update(tier=next(iter(valid)), source='label')
        return decision
    if verdict is not None:
        parsed = parse_verdict(verdict) if not (
            isinstance(verdict, dict) and 'status' in verdict) else verdict
        if parsed['status'] == 'classified':
            decision.update(tier=parsed['tier'], source='reclassify',
                            reason=parsed.get('reason') or None)
            return decision
        decision['reason'] = 'insufficient_info: %s' % parsed.get('reason', '')
        return decision
    if scope_changed and len(valid) == 1 and not invalid:
        # An explicit scope change invalidates the stored label for this
        # dispatch; without a fresh verdict the fallback still applies.
        decision['reason'] = 'scope_changed_without_verdict'
    elif decision['conflict']:
        decision['reason'] = 'label_conflict_without_verdict'
    else:
        decision['reason'] = 'no_tier_label'
    return decision


def judge_tier(issue):
    """The ``goals.judge`` taskTier hint on a snapshot issue, or None.

    The relevance judge may annotate an eligible issue's ``goalJudgement``
    with ``taskTier``/``tierReason`` (issue #528). Only a whitelisted tier
    counts; a missing, null or out-of-contract value is no hint at all, so a
    corrupt annotation can never leak into a dispatch decision.
    """
    judgement = issue.get('goalJudgement') if isinstance(issue, dict) else None
    if not isinstance(judgement, dict):
        return None
    tier = judgement.get('taskTier')
    if not isinstance(tier, str) or tier.strip().lower() not in TIERS:
        return None
    reason = judgement.get('tierReason')
    return (tier.strip().lower(),
            reason.strip() if isinstance(reason, str) and reason.strip() else None)


def resolve_dispatch(issue, entry):
    """Resolve the tier for one dispatch from its issue record and verdict entry.

    ``entry`` is the issue's ``taskTierVerdicts`` record from the private
    launch config (``{"tier","reason",...,"inputDigest","scope",
    "scopeChanged"}``), or None. A recorded ``inputDigest`` that no longer
    matches the frozen issue marks the verdict stale: it is ignored, and the
    dispatch falls back to ``standard`` — but only when the decision actually
    depended on that verdict. A unique valid ``task-tier:*`` label is
    authoritative on its own and is never polluted by an unrelated stale
    verdict.

    Source priority (issue #528): label > ``taskTierVerdicts`` verdict >
    ``goals.judge`` cache ``taskTier`` > ``standard``. The judge hint is read
    from the issue's ``goalJudgement`` annotation and applies only when the
    label/verdict chain produced no tier (decision source ``default``); the
    resulting decision names ``source: 'judge'``. An explicit
    ``scopeChanged`` verdict invalidates every issue-derived tier for this
    dispatch — label, stale verdict and the judge hint alike — because the
    cached annotation only describes the original issue, so the judge source
    is skipped too and the dispatch falls back to ``standard``.
    """
    verdict = None
    scope_changed = False
    stale = False
    if isinstance(entry, dict):
        scope_changed = entry.get('scopeChanged') is True
        expected = entry.get('inputDigest')
        scope = entry.get('scope') or None
        if expected is not None and expected != classification_digest(issue, scope=scope):
            stale = True
        else:
            verdict = {key: entry[key] for key in ('tier', 'reason', 'insufficient')
                       if key in entry}
    decision = resolve_tier(issue.get('labels') or [],
                            verdict=verdict, scope_changed=scope_changed)
    decision['inputDigest'] = classification_digest(issue)
    if stale and decision['source'] != 'label':
        decision['source'] = 'default'
        decision['reason'] = 'stale_verdict: %s' % (decision.get('reason') or 'digest_mismatch')
    if decision['source'] == 'default' and not scope_changed:
        hint = judge_tier(issue)
        if hint is not None:
            tier, reason = hint
            prior = decision.get('reason')
            decision['tier'] = tier
            decision['source'] = 'judge'
            if reason:
                decision['reason'] = ('%s; judge: %s' % (prior, reason)
                                      if prior else 'judge: %s' % reason)
    return decision


def verdicts_entry(config, issue_record):
    """The ``taskTierVerdicts`` entry for one issue number, or None."""
    verdicts = (config or {}).get('taskTierVerdicts')
    if not isinstance(verdicts, dict):
        return None
    return verdicts.get(str(issue_record.get('number')))


def label_plan(labels, tier):
    """The exact ``github.updateIssue`` label edit for one tier.

    Only ``task-tier:*`` labels are touched: the target label is added when
    missing and every other tier label — stale, conflicting or invalid — is
    removed. Non-tier labels are never named, so they are preserved. An
    already-correct issue plans no write at all.
    """
    require(isinstance(tier, str) and tier in TIERS, 'invalid_tier', repr(tier))
    target = TIER_LABEL_PREFIX + tier
    tier_names = [label for label in (labels or [])
                  if isinstance(label, str) and label.startswith(TIER_LABEL_PREFIX)]
    add = [] if target in tier_names else [target]
    remove = sorted(label for label in tier_names if label != target)
    return {'addLabels': add, 'removeLabels': remove,
            'unchanged': not add and not remove}


def labels_verified(labels, tier):
    """True when the issue carries exactly ``task-tier:<tier>`` and no other."""
    valid, invalid = tier_labels(labels)
    return valid == {tier} and not invalid


def _read_labels(transport, args, repo, number):
    response = transport(args.metadata, args.runtime_id, 'github.workItem',
                         {'repo': repo, 'type': 'issue', 'number': number},
                         args.timeout)
    if not isinstance(response, dict) or response.get('ok') is not True:
        raise TierError('issue_read_refused',
                        str(((response or {}).get('error') or {}).get('code')))
    result = response.get('result')
    require(isinstance(result, dict), 'issue_read_invalid')
    labels = result.get('labels')
    require(isinstance(labels, list), 'issue_labels_missing')
    return labels


def _apply_labels_plan(args, transport, labels, tier, *, execute):
    """Plan or apply the tier write against an already-read label set.

    The caller owns the live read so a guard decision and the update it
    authorizes can never observe two different label sets (issue #555).
    """
    plan = label_plan(labels, tier)
    if plan['unchanged']:
        return {'mode': 'unchanged', 'issue': args.issue, 'tier': tier,
                'verified': True}
    if not execute:
        return {'mode': 'preview', 'issue': args.issue, 'tier': tier,
                'plan': plan, 'sent': False}
    response = transport(args.metadata, args.runtime_id, 'github.updateIssue',
                         {'repo': args.repo, 'number': args.issue,
                          'updates': {'addLabels': plan['addLabels'],
                                      'removeLabels': plan['removeLabels']}},
                         args.timeout)
    if not isinstance(response, dict) or response.get('ok') is not True:
        raise TierError('label_write_refused',
                        str(((response or {}).get('error') or {}).get('code')))
    after = _read_labels(transport, args, args.repo, args.issue)
    verified = labels_verified(after, tier)
    return {'mode': 'applied', 'issue': args.issue, 'tier': tier,
            'plan': plan, 'verified': verified,
            'labelsAfter': sorted(after)}


def apply_labels(args, transport, *, execute=False):
    """Plan or apply the single ``task-tier:*`` write for one issue.

    Dry-run (``execute=False``) only reads and reports the plan. Execute sends
    one ``github.updateIssue`` carrying only ``addLabels``/``removeLabels``,
    then reads the issue back and verifies the tier label set — a mismatch is
    a failure, never a silent success. Re-running on an already-correct issue
    performs no write.
    """
    repo = args.repo
    require(isinstance(repo, str) and repo.strip(), 'repo_required')
    require(type(args.issue) is int and args.issue > 0, 'positive_issue_required')
    labels = _read_labels(transport, args, repo, args.issue)
    return _apply_labels_plan(args, transport, labels, args.tier, execute=execute)


def backfill_tier(args, transport, *, tier, execute=False, write_guard=None):
    """Write ``task-tier:<tier>`` only when the issue has no valid tier label.

    The unattended ``goals.judge`` hint backfill (issue #555) reuses the one
    write path but must never replace an existing classification: the single
    live read that guards the decision is the same read the update is built
    from, so a ``task-tier:*`` label that lands between a precheck and the
    write cannot be overwritten. Any valid tier label — unique, conflicting,
    or mixed with invalid ``task-tier:*`` names — reports ``unchanged``;
    invalid tier labels alone do not count as a classification and are cleaned
    by the usual plan. ``write_guard``, when given, runs after that live read
    and immediately before ``github.updateIssue``; a non-None return value
    refuses the write and reports ``skipped`` with the reason, so a caller
    driving a batch can re-validate authorization per write. ``verify_failed``
    is a reported status, not an exception; only transport/usage failures
    raise ``TierError``.
    """
    require(isinstance(tier, str) and tier in TIERS, 'invalid_tier', repr(tier))
    repo = args.repo
    require(isinstance(repo, str) and repo.strip(), 'repo_required')
    require(type(args.issue) is int and args.issue > 0, 'positive_issue_required')
    labels = _read_labels(transport, args, repo, args.issue)
    valid, _invalid = tier_labels(labels)
    if valid:
        return {'ok': True, 'status': 'unchanged', 'issue': args.issue,
                'tier': sorted(valid)[0] if len(valid) == 1 else None,
                'labelTiers': sorted(valid)}
    if execute and write_guard is not None:
        refusal = write_guard()
        if refusal is not None:
            return {'ok': True, 'status': 'skipped', 'issue': args.issue,
                    'tier': tier, 'reason': refusal}
    outcome = _apply_labels_plan(args, transport, labels, tier, execute=execute)
    if outcome['mode'] == 'unchanged':
        return {'ok': True, 'status': 'unchanged', 'issue': args.issue,
                'tier': tier}
    if outcome['mode'] == 'preview':
        return {'ok': True, 'status': 'planned', 'issue': args.issue,
                'tier': tier, 'plan': outcome.get('plan')}
    verified = outcome.get('verified') is True
    result = {'ok': True,
              'status': 'classified' if verified else 'verify_failed',
              'issue': args.issue, 'tier': tier, 'verified': verified}
    if not verified:
        result['labelsAfter'] = outcome.get('labelsAfter')
    return result


def _load_json(path, code):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError) as error:
        raise TierError(code, type(error).__name__) from error


def _issue_record(value):
    require(isinstance(value, dict), 'issue_file_invalid')
    return value


def _verdict_map(path):
    """``{"<number>": <verdict>}`` — raw classifier text or a JSON verdict."""
    doc = _load_json(path, 'verdicts_file_invalid')
    require(isinstance(doc, dict), 'verdicts_file_invalid')
    return doc


def _parsed_verdict(entry):
    """Accept raw classifier output or an already-parsed verdict dict."""
    if isinstance(entry, dict) and 'status' in entry:
        status = entry.get('status')
        require(status in ('classified', 'insufficient'), 'invalid_verdict',
                'unknown_status')
        if status == 'insufficient':
            require(entry.get('tier') is None, 'invalid_verdict',
                    'insufficient_with_tier')
            return parse_verdict({'insufficient': True, 'reason': entry.get('reason')})
        require(entry.get('insufficient') is not True, 'invalid_verdict',
                'conflicting_verdict')
        return parse_verdict({'tier': entry.get('tier'), 'reason': entry.get('reason')})
    return parse_verdict(entry)


def _label_write_args(template, number, tier):
    return argparse.Namespace(repo=template.repo, issue=number, tier=tier,
                              issue_file=None, execute=template.execute,
                              metadata=template.metadata,
                              runtime_id=template.runtime_id,
                              timeout=template.timeout)


def backfill(args, transport):
    """Batch ``task-tier:*`` labeling for existing issues (issue #260).

    Issues are selected by ``--issues`` (comma list) or ``--query``/``--limit``
    through ``github.listWorkItems``. Each issue is read once; an already
    correct unique tier label reports ``unchanged`` without needing a verdict.
    Otherwise the ``--verdicts-file`` entry for that issue decides: missing →
    ``missing_verdict``, unparseable → ``classifier_error`` (both retryable),
    ``insufficient`` → ``insufficient``, classified → the single
    ``apply_labels`` write path with read-back. Dry-run (default) only plans.
    """
    require(isinstance(args.repo, str) and args.repo.strip(), 'repo_required')
    verdicts = _verdict_map(args.verdicts_file) if args.verdicts_file else {}
    numbers = []
    if args.issues:
        for part in args.issues.split(','):
            part = part.strip()
            require(part.isdigit() and int(part) > 0, 'invalid_issue_list', part)
            numbers.append(int(part))
    else:
        require(args.query, 'issues_or_query_required')
        require(args.limit is None or args.limit > 0, 'invalid_limit')
        listing = transport(args.metadata, args.runtime_id, 'github.listWorkItems',
                            {'repo': args.repo, 'query': args.query,
                             'limit': args.limit or 50, 'page': 1, 'noCache': True},
                            args.timeout)
        require(isinstance(listing, dict) and listing.get('ok') is True,
                'issue_listing_refused')
        items = (listing.get('result') or {}).get('items') or []
        numbers = [item['number'] for item in items
                   if isinstance(item, dict) and item.get('type') == 'issue'
                   and type(item.get('number')) is int]
    results = []
    for number in numbers:
        labels = _read_labels(transport, args, args.repo, number)
        valid, invalid = tier_labels(labels)
        if len(valid) == 1 and not invalid:
            results.append({'issue': number, 'status': 'unchanged',
                            'tier': next(iter(valid))})
            continue
        entry = verdicts.get(str(number))
        if entry is None:
            results.append({'issue': number, 'status': 'missing_verdict'})
            continue
        try:
            parsed = _parsed_verdict(entry)
        except TierError as error:
            results.append({'issue': number, 'status': 'classifier_error',
                            'reason': error.code})
            continue
        if parsed['status'] == 'insufficient':
            results.append({'issue': number, 'status': 'insufficient',
                            'reason': parsed.get('reason') or None})
            continue
        tier = parsed['tier']
        if args.execute:
            outcome = apply_labels(_label_write_args(args, number, tier), transport,
                                   execute=True)
            verified = outcome.get('verified') is True
            row = {'issue': number, 'status': 'classified' if verified else 'verify_failed',
                   'tier': tier, 'verified': verified}
            if not verified:
                row['labelsAfter'] = outcome.get('labelsAfter')
            results.append(row)
        else:
            plan = label_plan(labels, tier)
            results.append({'issue': number, 'status': 'planned', 'tier': tier,
                            'plan': plan})
    retry = [row['issue'] for row in results
             if row['status'] in ('missing_verdict', 'classifier_error', 'verify_failed')]
    return {'mode': 'applied' if args.execute else 'preview',
            'results': results, 'retry': retry}


def after_create(args, transport):
    """Post-create ``task-tier:*`` labeling hook (issue #260).

    Runs after the issue exists, so it can never block creation: every
    classification outcome — including insufficient material and classifier
    errors — returns ``ok`` with a ``status`` the caller records for a later
    ``backfill`` retry. Only transport/usage failures raise ``TierError``.
    """
    require(isinstance(args.repo, str) and args.repo.strip(), 'repo_required')
    require(type(args.issue) is int and args.issue > 0, 'positive_issue_required')
    labels = _read_labels(transport, args, args.repo, args.issue)
    verdict = None
    verdict_error = None
    if args.verdict_file:
        try:
            raw = Path(args.verdict_file).read_text()
        except OSError as error:
            raise TierError('verdict_file_invalid', type(error).__name__) from error
        try:
            loaded = json.loads(raw)
        except ValueError:
            loaded = raw
        try:
            verdict = _parsed_verdict(loaded)
        except TierError as error:
            verdict_error = error.code
    if verdict_error is not None:
        return {'ok': True, 'status': 'classifier_error', 'issue': args.issue,
                'reason': verdict_error}
    decision = resolve_tier(labels, verdict=verdict)
    if decision['source'] == 'label':
        return {'ok': True, 'status': 'unchanged', 'issue': args.issue,
                'tier': decision['tier']}
    if verdict is None:
        return {'ok': True, 'status': 'unclassified', 'issue': args.issue,
                'reason': decision.get('reason') or 'no_verdict'}
    if verdict['status'] == 'insufficient':
        return {'ok': True, 'status': 'insufficient', 'issue': args.issue,
                'reason': verdict.get('reason') or None}
    outcome = apply_labels(_label_write_args(args, args.issue, decision['tier']),
                           transport, execute=args.execute)
    if not args.execute:
        return {'ok': True, 'status': 'planned', 'issue': args.issue,
                'tier': decision['tier'], 'plan': outcome.get('plan')}
    verified = outcome.get('verified') is True
    result = {'ok': True, 'status': 'classified' if verified else 'verify_failed',
              'issue': args.issue, 'tier': decision['tier'], 'verified': verified}
    if not verified:
        result['labelsAfter'] = outcome.get('labelsAfter')
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)

    def issue_file_args(p):
        p.add_argument('--issue-file', required=True,
                       help='JSON issue record (number/title/body/labels/…)')

    p = sub.add_parser('prompt', help='Print the classification prompt for an issue')
    issue_file_args(p)
    p.add_argument('--scope', help='Dispatch scope override for this classification')

    p = sub.add_parser('resolve', help='Resolve the effective dispatch tier')
    issue_file_args(p)
    p.add_argument('--scope')
    p.add_argument('--scope-changed', action='store_true',
                   help='Treat the dispatch scope as explicitly changed')
    p.add_argument('--verdict-file',
                   help='JSON classifier verdict for this dispatch (file or raw text)')

    p = sub.add_parser('labels', help='Plan or apply the task-tier:* label write')
    p.add_argument('--repo', help='Repo selector (id:…); required for RPC modes')
    p.add_argument('--issue', type=int, help='Issue number; required for RPC modes')
    p.add_argument('--tier', required=True, choices=TIERS)
    p.add_argument('--issue-file',
                   help='Offline mode: JSON with {repo, number, labels}')
    p.add_argument('--execute', action='store_true',
                   help='Send github.updateIssue and read back; default is preview')
    p.add_argument('--metadata')
    p.add_argument('--runtime-id')
    p.add_argument('--timeout', type=float, default=60)

    p = sub.add_parser('backfill',
                       help='Batch task-tier:* labeling for existing issues')
    p.add_argument('--repo', help='Repo selector (id:…); required')
    p.add_argument('--issues', help='Comma-separated issue numbers')
    p.add_argument('--query', help='github.listWorkItems query when --issues absent')
    p.add_argument('--limit', type=int, help='Listing cap for --query mode')
    p.add_argument('--verdicts-file',
                   help='JSON {"<number>": <verdict>} from the shared classifier')
    p.add_argument('--execute', action='store_true',
                   help='Send github.updateIssue per issue; default is preview')
    p.add_argument('--metadata')
    p.add_argument('--runtime-id')
    p.add_argument('--timeout', type=float, default=60)

    p = sub.add_parser('after-create',
                       help='Post-create task-tier:* labeling; never blocks creation')
    p.add_argument('--repo', help='Repo selector (id:…); required')
    p.add_argument('--issue', type=int, required=True, help='Newly created issue number')
    p.add_argument('--verdict-file',
                   help='Classifier verdict (JSON object or raw text); optional')
    p.add_argument('--execute', action='store_true',
                   help='Send github.updateIssue; default is preview')
    p.add_argument('--metadata')
    p.add_argument('--runtime-id')
    p.add_argument('--timeout', type=float, default=60)

    args = parser.parse_args(argv)
    try:
        if args.command in ('prompt', 'resolve'):
            issue = _issue_record(_load_json(args.issue_file, 'issue_file_invalid'))
            if args.command == 'prompt':
                print(classification_prompt(issue, scope=args.scope))
                return 0
            verdict = None
            if args.verdict_file:
                raw = Path(args.verdict_file).read_text()
                try:
                    verdict = json.loads(raw)
                except ValueError:
                    verdict = raw  # raw classifier output; parse_verdict validates
            decision = resolve_tier(issue.get('labels') or [], verdict=verdict,
                                     scope_changed=args.scope_changed)
            decision['inputDigest'] = classification_digest(issue, scope=args.scope)
            print(json.dumps(decision, ensure_ascii=False, indent=2))
            return 0
        if args.command in ('backfill', 'after-create'):
            if not args.repo:
                raise TierError('repo_required')
            if not args.metadata or not args.runtime_id:
                raise TierError('missing_rpc_identity')
            if not 0 < args.timeout <= 600:
                raise TierError('invalid_timeout')
            from rpc_transport import call
            if args.command == 'backfill':
                result = backfill(args, call)
            else:
                result = after_create(args, call)
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0
        # labels
        if args.issue_file:
            doc = _issue_record(_load_json(args.issue_file, 'issue_file_invalid'))
            plan = label_plan(doc.get('labels') or [], args.tier)
            print(json.dumps({'mode': 'preview', 'issue': doc.get('number'),
                              'tier': args.tier, 'plan': plan,
                              'verified': labels_verified(doc.get('labels') or [], args.tier)},
                             ensure_ascii=False, indent=2))
            return 0
        if not args.repo or args.issue is None:
            raise TierError('missing_repo_or_issue')
        if not args.metadata or not args.runtime_id:
            raise TierError('missing_rpc_identity')
        if not 0 < args.timeout <= 600:
            raise TierError('invalid_timeout')
        from rpc_transport import call
        result = apply_labels(args, call, execute=args.execute)
        if args.execute and result.get('verified') is not True:
            print(json.dumps({'ok': False, 'error': {'code': 'label_verify_failed',
                                                    'result': result}},
                             ensure_ascii=False), file=sys.stderr)
            return 1
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except TierError as error:
        print(json.dumps({'ok': False, 'error': {'code': error.code,
                                                'message': str(error)}},
                         ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
