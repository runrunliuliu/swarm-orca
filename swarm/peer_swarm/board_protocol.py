"""Structured low-noise Board protocol: consumer-side validation, folding, cold-start snapshot.

Peer Swarm M2 (design `docs/design/peer-long-horizon/README.md` §4.3). Workers post through the
ordinary `orchestration board-post` verb; there is no posting wrapper and no schema change. This
module is the deterministic consumer: it classifies each stored post against the controlled
primary-tag vocabulary, enforces the per-tag `key=value` field contract, soft-expires `claim`s,
folds duplicates and compiles the bounded onboarding snapshot a later generation reads at cold
start. A post that violates the contract is `malformed` or `demoted` — it degrades a view, it
never crashes one, and it is never silently promoted into a structured section.

Post shape: the camelCase `BoardPostDetail` the Board export/inspect RPCs return (`postId`, `seq`,
`authorDispatchId`, `title`, `tags`, `body`, `createdAt`, ...). `body` must carry its
`key=value` fields in the first field block (consecutive `key=value` lines before the first
prose line); later prose is display text only.

Release semantics for an active `claim`: TTL expiry (`ttl=` minutes, default 60, measured from
`createdAt`), a later `retire` post by the same author, or a `merge_ok` for the claim's own
`branch=` field or for a branch named by that author's `patch_summary` posts posted *after* the
claim, where the merge verdict comes from the integrator's records (last verdict per branch
wins).
"""

import re
from datetime import datetime, timedelta, timezone

TAGS = ("claim", "fact", "observed", "fail", "patch_summary", "suggestion",
        "suggestion_reply", "retire")
_TAG_SET = frozenset(TAGS)

# `evidence=` must carry a real pointer; these tokens are placeholders, matched on word
# boundaries so "pending" inside an unrelated word cannot false-flag and "tbd-ish" still can.
PLACEHOLDER_TOKENS = ("tbd", "pending", "unverified", "todo")
_PLACEHOLDER_RE = re.compile(r"\b(?:tbd|pending|unverified|todo)\b", re.IGNORECASE)

_FIELD_RE = re.compile(r"^\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*?)\s*$")
_SUGGESTION_DECISIONS = ("adopt", "decline")
_RETIRE_STATUSES = ("done", "handoff")
_MERGE_RESULTS = ("merge_ok", "merge_conflict", "merge_fail")

# Per-tag contract: fields that must be present and non-empty. `evidence` additionally refuses
# placeholder tokens; `fail.repro` absence demotes instead of malforming (design §4.3.1).
_REQUIRED_FIELDS = {
    "claim": ("scope",),
    "fact": (),
    "observed": (),
    "fail": ("repro",),
    "patch_summary": ("branch", "head_sha", "evidence"),
    "suggestion": ("target", "change", "evidence"),
    "suggestion_reply": ("ref", "decision", "reason"),
    "retire": ("generation", "status", "next"),
}
_EVIDENCE_FIELDS = {"patch_summary": ("evidence",), "suggestion": ("evidence",)}
_CLAIM_DEFAULT_TTL_MINUTES = 60

SNAPSHOT_MERGE_LIMIT = 5
SNAPSHOT_LINE_LIMIT = 200


def _text(value):
    return value if isinstance(value, str) else ""


def _post_get(post, *names):
    for name in names:
        value = post.get(name)
        if value is not None:
            return value
    return None


def post_id(post):
    return _text(_post_get(post, "postId", "post_id", "id"))


def post_seq(post):
    value = _post_get(post, "seq", "sequence")
    return value if isinstance(value, int) and not isinstance(value, bool) else 0


def author_of(post):
    return _text(_post_get(post, "authorDispatchId", "author_dispatch_id", "author"))


def tags_of(post):
    tags = _post_get(post, "tags", "tag") or []
    if isinstance(tags, str):
        tags = [part.strip() for part in tags.split(",") if part.strip()]
    return [tag for tag in tags if isinstance(tag, str)]


def parse_fields(body):
    """The leading `key=value` block of a post body, as an ordered dict.

    Only the first contiguous run of field lines counts: the first line that is neither blank nor
    a field ends the block, so prose can never be re-read as a field. A repeated key keeps its
    first value — the contract names each field once.
    """
    fields = {}
    for line in _text(body).splitlines():
        if not line.strip():
            continue
        match = _FIELD_RE.match(line)
        if not match:
            break
        key, value = match.group(1), match.group(2)
        if key not in fields:
            fields[key] = value
    return fields


def primary_tag(tags):
    """The first controlled tag in the post's own tag order, or None.

    Several controlled tags are not an error here: the first one wins deterministically and
    `classify` records `multiple_primary_tags` so the view can still show the post.
    """
    controlled = [tag for tag in tags if tag in _TAG_SET]
    return controlled[0] if controlled else None


def _parse_instant(value):
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def _placeholder_evidence(fields, kind):
    for key in _EVIDENCE_FIELDS.get(kind, ()):
        value = fields.get(key, "")
        if _PLACEHOLDER_RE.search(value):
            return key
    return None


def classify(post, *, now=None):
    """One post -> one structured record. Never raises on post content.

    `status` is one of:
      * `other`     — no controlled primary tag; free-form Board content, kept out of sections;
      * `ok`        — the tag's required fields are present and legal;
      * `demoted`   — a `fail` without `repro=`: shown, but never in the active-fail section;
      * `malformed` — a required field is missing/illegal, or `evidence=` is absent or a
                      placeholder. Malformed posts stay visible as malformed, never promoted.
    """
    tags = tags_of(post)
    kind = primary_tag(tags)
    fields = parse_fields(post.get("body"))
    problems = []
    controlled = [tag for tag in tags if tag in _TAG_SET]
    if len(controlled) > 1:
        problems.append("multiple_primary_tags")

    status = "ok"
    if kind is None:
        status = "other"
    elif kind == "suggestion_reply":
        decision = fields.get("decision", "")
        if decision not in _SUGGESTION_DECISIONS:
            problems.append("decision_invalid")
            status = "malformed"
    elif kind == "retire":
        status_value = fields.get("status", "")
        if status_value not in _RETIRE_STATUSES:
            problems.append("status_invalid")
            status = "malformed"
        generation = fields.get("generation", "")
        try:
            int(generation)
        except (TypeError, ValueError):
            problems.append("generation_invalid")
            status = "malformed"

    missing = [key for key in _REQUIRED_FIELDS.get(kind, ())
               if not fields.get(key, "").strip()]
    if missing:
        problems.append("missing_fields")
        status = "demoted" if kind == "fail" and missing == ["repro"] else "malformed"
    else:
        bad_evidence = _placeholder_evidence(fields, kind)
        if bad_evidence:
            problems.append("placeholder_evidence")
            status = "malformed"
        elif kind == "claim":
            ttl = fields.get("ttl", "")
            if ttl.strip():
                try:
                    if int(ttl) <= 0:
                        raise ValueError
                except (TypeError, ValueError):
                    problems.append("ttl_invalid")
                    status = "malformed"

    return {
        "postId": post_id(post),
        "seq": post_seq(post),
        "author": author_of(post),
        "title": _text(_post_get(post, "title")),
        "tags": tags,
        "kind": kind,
        "status": status,
        "fields": fields,
        "problems": problems,
        "createdAt": _post_get(post, "createdAt", "created_at"),
        "body": _text(post.get("body")),
    }


def classify_all(posts):
    """Posts in input order -> (records, problems). `problems` counts non-ok statuses."""
    records = [classify(post) for post in posts]
    counts = {"ok": 0, "other": 0, "demoted": 0, "malformed": 0}
    for record in records:
        counts[record["status"]] += 1
    return records, counts


# -- claim lifecycle ---------------------------------------------------------------------


def claim_expires_at(record):
    created = _parse_instant(record.get("createdAt"))
    if created is None:
        return None
    try:
        ttl = int(record["fields"].get("ttl", "") or _CLAIM_DEFAULT_TTL_MINUTES)
    except (TypeError, ValueError):
        ttl = _CLAIM_DEFAULT_TTL_MINUTES
    return created + timedelta(minutes=max(ttl, 1))


def _merge_branch(record):
    return _text(record.get("branch") or record.get("sourceBranch")
                 or record.get("source_branch")).strip()


def _merge_result(record):
    return _text(record.get("result") or record.get("outcome")
                 or record.get("verdict") or record.get("status")).strip()


def merge_verdicts(merge_records):
    """integrator.jsonl rows -> {branch: last recognized verdict}. Order is input order."""
    verdicts = {}
    for record in merge_records or ():
        if not isinstance(record, dict):
            continue
        result = _merge_result(record)
        branch = _merge_branch(record)
        if result in _MERGE_RESULTS and branch:
            verdicts[branch] = result
    return verdicts


def _claim_branches(record, by_author):
    """Branches a claim can be released through: its own `branch=` plus its author's
    `patch_summary` branches (the merge verdict names a branch, not a post).

    Only a `patch_summary` posted *after* the claim counts — an earlier merged delivery must not
    release a claim the same author made later. An authorless claim matches no author's posts.
    """
    branches = set()
    own = record["fields"].get("branch", "").strip()
    if own:
        branches.add(own)
    author = record["author"]
    if not author:
        return branches
    for other in by_author.get(author, ()):
        if (other["kind"] == "patch_summary" and other["status"] == "ok"
                and other["seq"] > record["seq"]):
            branch = other["fields"].get("branch", "").strip()
            if branch:
                branches.add(branch)
    return branches


def active_claims(records, *, now=None, merge_records=None):
    """`ok` claim records that are still active, oldest seq first.

    A claim leaves the active set when its TTL has passed (`now` injectable for tests), when the
    same author posted a later `retire`, or when a branch it can be released through — its own
    `branch=` field or a branch named by that author's `patch_summary` posts — has a final
    `merge_ok` verdict. A `merge_conflict`/`merge_fail` last verdict is not release evidence;
    a claim with no branch evidence at all stays active until TTL or retire.
    """
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    verdicts = merge_verdicts(merge_records)
    by_author = {}
    for record in records:
        by_author.setdefault(record["author"], []).append(record)
    retired_after = {}
    for record in records:
        if record["kind"] == "retire" and record["status"] == "ok":
            retired_after.setdefault(record["author"], []).append(record["seq"])

    active = []
    for record in records:
        if record["kind"] != "claim" or record["status"] != "ok":
            continue
        expires = claim_expires_at(record)
        if expires is not None and now >= expires:
            continue
        author = record["author"]
        if author and any(seq > record["seq"]
                          for seq in retired_after.get(author, ())):
            continue
        branches = _claim_branches(record, by_author)
        if branches and any(verdicts.get(branch) == "merge_ok" for branch in branches):
            continue
        active.append(record)
    active.sort(key=lambda record: (record["seq"], record["postId"]))
    return active


def answered_suggestion_ids(records):
    """post_ids a valid `suggestion_reply` closed (adopt or decline both answer)."""
    answered = set()
    for record in records:
        if record["kind"] == "suggestion_reply" and record["status"] == "ok":
            ref = record["fields"].get("ref", "").strip()
            if ref:
                answered.add(ref)
    return answered


# -- folding --------------------------------------------------------------------------------


def _anchor_key(record):
    anchor = record["fields"].get("anchor", "").strip()
    if not anchor:
        return None
    return "anchor:" + " ".join(anchor.lower().split())


def _text_key(record):
    normalized = " ".join((record["title"] + " " + record["body"]).lower().split())
    return "text:" + normalized if normalized else None


def fold_key(record):
    """The dedup key for fact/observed/fail: shared code anchor first, else normalized text."""
    return _anchor_key(record) or _text_key(record)


_FOLD_KINDS = ("fact", "observed", "fail")


def _fold_bucket(record):
    """`fail` folds only with `fail`: a fact and a fail sharing one anchor are different claims
    and must each keep their own snapshot section."""
    return "fail" if record["kind"] == "fail" else "shared"


def _fold_groups(records, *, statuses=("ok",)):
    """(bucket, fold_key) -> seq-sorted member records; keyless posts fold only onto themselves."""
    groups = {}
    for record in records:
        if record["kind"] not in _FOLD_KINDS or record["status"] not in statuses:
            continue
        key = fold_key(record) or ("post", record["postId"], record["seq"])
        groups.setdefault((_fold_bucket(record), key), []).append(record)
    for group in groups.values():
        group.sort(key=lambda record: (record["seq"], record["postId"]))
    return groups


def fold(records, kinds=("fact", "observed", "fail")):
    """Group foldable records by `(bucket, fold_key)`; each group keeps seq order.

    Returns {(bucket, key): [records]}; every status counts toward `(xN)` so the multiplicity
    stays honest even when a member is malformed or demoted. `fail` never shares a bucket with
    `fact`/`observed`, so an active regression cannot be swallowed by a folded fact.
    """
    groups = {}
    for record in records:
        if record["kind"] not in kinds:
            continue
        key = fold_key(record)
        if key is None:
            continue
        groups.setdefault((_fold_bucket(record), key), []).append(record)
    for group in groups.values():
        group.sort(key=lambda record: (record["seq"], record["postId"]))
    return groups


# -- snapshot ---------------------------------------------------------------------------------


def _clip(text, limit=SNAPSHOT_LINE_LIMIT):
    text = " ".join(_text(text).split())
    if len(text) <= limit:
        return text
    return text[: max(0, limit - 1)].rstrip() + "…"


def _claim_line(record, now):
    fields = record["fields"]
    expires = claim_expires_at(record)
    left = ""
    if expires is not None:
        remaining = expires - now
        left = " left=%dm" % max(0, int(remaining.total_seconds() // 60))
    branch = fields.get("branch", "").strip()
    tail = (" branch=" + branch) if branch else ""
    return "- %s scope=%s ttl=%s%s by %s seq=%d%s" % (
        record["postId"], _clip(fields.get("scope", ""), 120),
        fields.get("ttl", "") or str(_CLAIM_DEFAULT_TTL_MINUTES), left + tail,
        record["author"] or "?", record["seq"], _title_suffix(record))


def _title_suffix(record):
    title = _clip(record["title"], 80)
    return (" | " + title) if title else ""


def _field_line(record, keys):
    parts = ["%s=%s" % (key, _clip(record["fields"].get(key, ""), 80)) for key in keys]
    return "- %s %s by %s seq=%d%s" % (
        record["postId"], " ".join(parts), record["author"] or "?", record["seq"],
        _title_suffix(record))


def _merge_line(record):
    result = _merge_result(record)
    sha = _text(record.get("headSha") or record.get("head_sha")
                or record.get("sourceSha") or record.get("source_sha")).strip()
    new_main = _text(record.get("newMainSha") or record.get("new_main_sha")).strip()
    at = _text(record.get("at") or record.get("finishedAt") or record.get("mergedAt")
               or record.get("observedAt") or record.get("observed_at")).strip()
    parts = [result or "unknown"]
    branch = _merge_branch(record)
    if branch:
        parts.append("branch=" + branch)
    if sha:
        parts.append("sha=" + sha[:12])
    if new_main:
        parts.append("main=" + new_main[:12])
    if at:
        parts.append("at=" + at)
    return "- " + " ".join(parts)


def _snapshot_entries(records, *, main_head, merge_records, generation, now, budget=None):
    """Ordered (section, line) candidates; the packer decides what fits the byte budget."""
    entries = []
    merges = [record for record in (merge_records or ())
              if isinstance(record, dict) and _merge_result(record) in _MERGE_RESULTS]
    recent = merges[-SNAPSHOT_MERGE_LIMIT:]
    answered = answered_suggestion_ids(records)
    claims = active_claims(records, now=now, merge_records=merge_records)
    fold_groups = _fold_groups(records)

    header = ["# peer board snapshot"]
    meta = []
    if generation is not None:
        meta.append("gen=%s" % generation)
    meta.append("main=%s" % (_clip(main_head, 12) if main_head else "unknown"))
    meta.append("at=%s" % now.isoformat())
    entries.append(("header", header + [" ".join(meta)]))

    if isinstance(budget, dict):
        # budget_guard's warning surface (M4b): used/max tokens, coverage honesty and the
        # thresholds already fired — a respawned generation sees the budget it inherits.
        used = budget.get("usedTokens")
        maximum = budget.get("maxTokens")
        lines = ["## budget guard",
                 "- tokens=%s/%s coverage=%s" % (
                     used if isinstance(used, int) and not isinstance(used, bool)
                     else "unknown",
                     maximum if isinstance(maximum, int) and not isinstance(maximum, bool)
                     else "unknown",
                     _text(budget.get("coverage")) or "unknown")]
        for warning in budget.get("warnings") or ():
            if isinstance(warning, dict) and isinstance(warning.get("threshold"), int):
                lines.append("- warning=budget_%d used=%s/%s" % (
                    warning["threshold"], used, maximum))
        entries.append(("budget", lines))

    if recent:
        lines = ["## merges (last %d)" % len(recent)]
        lines += [_merge_line(record) for record in recent]
        entries.append(("merges", lines))

    if claims:
        lines = ["## active claims"]
        lines += [_claim_line(record, now) for record in claims]
        entries.append(("claims", lines))

    pending = [record for record in records
               if record["kind"] == "suggestion" and record["status"] == "ok"
               and record["postId"] and record["postId"] not in answered]
    pending.sort(key=lambda record: (record["seq"], record["postId"]))
    if pending:
        lines = ["## unanswered suggestions"]
        for record in pending:
            lines.append(_field_line(record, ("target", "change", "evidence")))
        entries.append(("suggestions", lines))

    fail_entries = []
    fact_entries = []
    for _key, group in fold_groups.items():
        canonical = group[0]
        count = len(group)
        suffix = " (x%d)" % count if count > 1 else ""
        if canonical["kind"] == "fail":
            fail_entries.append((min(r["seq"] for r in group),
                                 "- %s fail repro=%s anchor=%s by %s seq=%d%s%s" % (
                                     canonical["postId"],
                                     _clip(canonical["fields"].get("repro", ""), 80),
                                     _clip(canonical["fields"].get("anchor", ""), 80),
                                     canonical["author"] or "?", canonical["seq"],
                                     _title_suffix(canonical), suffix)))
        else:
            anchor = canonical["fields"].get("anchor", "").strip()
            fact_entries.append((min(r["seq"] for r in group),
                                 "- %s %s anchor=%s by %s seq=%d%s%s" % (
                                     canonical["postId"], canonical["kind"],
                                     _clip(anchor, 80), canonical["author"] or "?",
                                     canonical["seq"], _title_suffix(canonical), suffix)))
    fail_entries.sort(key=lambda item: item[0])
    fact_entries.sort(key=lambda item: item[0])
    if fail_entries:
        entries.append(("fails", ["## active fails"] + [line for _seq, line in fail_entries]))
    if fact_entries:
        entries.append(("facts", ["## key facts"] + [line for _seq, line in fact_entries]))

    malformed = sum(1 for r in records if r["status"] == "malformed")
    demoted = sum(1 for r in records if r["status"] == "demoted")
    if malformed or demoted:
        entries.append(("notes", ["## degraded posts",
                                  "- malformed=%d demoted=%d" % (malformed, demoted)]))
    return entries


def _pack(entries, max_bytes):
    """Greedily pack section lines under the byte cap; later sections are lower priority.

    A line that does not fit is skipped, not fatal: a shorter later line may still fit. When any
    candidate line was dropped, a truncation footer is reserved and the pack is redone once, so
    the output always stays within `max_bytes` UTF-8 bytes.
    """
    footer = "\n(snapshot truncated)\n"
    footer_bytes = len(footer.encode("utf-8"))

    def attempt(budget):
        out = []
        dropped = 0
        used = 0
        for _section, lines in entries:
            kept = []
            tentative = used
            for line in lines:
                size = len((line + "\n").encode("utf-8"))
                if tentative + size <= budget:
                    kept.append(line)
                    tentative += size
                else:
                    dropped += 1
            # A section header without a single kept body line is an orphan: emit nothing.
            if len(lines) > 1 and len(kept) <= 1:
                dropped += len(kept)
                continue
            for line in kept:
                out.append(line + "\n")
            used = tentative
        return "".join(out), dropped

    text, dropped = attempt(max_bytes)
    if dropped and footer_bytes < max_bytes:
        text, _ = attempt(max_bytes - footer_bytes)
        text += footer
    return text


def compile_onboarding_snapshot(*, posts, main_head=None, merge_records=None,
                                generation=None, max_bytes, now=None, budget=None):
    """The cold-start Markdown snapshot, hard-capped at `max_bytes` UTF-8 bytes.

    Sections are emitted in the fixed design order — recent merge verdicts, active claims,
    unanswered suggestions, active fails, folded key facts — and a deterministic packer drops
    whole lines, lowest priority first, until the budget holds. `posts` is the flat post list
    (export `posts` detail pages concatenated by the caller); `merge_records` is the parsed
    `integrator.jsonl` content. The result is prompt text: it summarizes Board state and asserts
    nothing the posts did not already claim.
    """
    max_bytes = int(max_bytes)
    if max_bytes <= 0:
        return ""
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    records, _counts = classify_all(posts or ())
    entries = _snapshot_entries(records, main_head=main_head,
                                merge_records=merge_records, generation=generation, now=now,
                                budget=budget)
    text = _pack(entries, max_bytes)
    encoded = text.encode("utf-8")
    if len(encoded) > max_bytes:  # defensive: the packer is exact, this is a hard guarantee
        text = encoded[:max_bytes].decode("utf-8", errors="ignore")
    return text
