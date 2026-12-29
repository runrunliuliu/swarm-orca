"""Server-side two-level cold-start snapshot for the Remote Board (design §3.1.3).

The single-machine path compiles one flat `compile_onboarding_snapshot` under one byte
budget; at 512-way concurrency the active claim set alone can exceed that, so the remote
service pre-compiles two zones server-side:

* **global zone** (≤ 4 KB): trial/main/generation header, the last merge verdicts, the
  highest-frequency folded `fail` anchors, and section totals — enough for a cold Worker
  to know the trial's shape without any module context;
* **module zone** (≤ 12 KB): active claims, unanswered suggestions and folded facts,
  ordered so `focusScopes` matches come first, then most-recent activity.

`max_bytes` is a hard cap on the concatenation: the global zone gets at most a quarter of
the budget (capped at 4 KB) and the module zone gets the remainder (capped at 12 KB), so
the default `snapshotMaxBytes: 16384` reproduces the design's 4 KB + 12 KB split exactly
and any smaller plan value still holds. All classification reuses `peer_swarm.
board_protocol` — vocabulary, TTL soft-expiry, retire/merge_ok release and `(xN)` folding
are the same code the local backend runs, which is what makes the shared contract suite
meaningful.

Merge verdicts are *not* Board posts: they arrive through the store's internal
`record_verdict` input (the Merge Train is a C2 producer) and are projected here as
`integrator.jsonl`-shaped records for `board_protocol.merge_verdicts`.
"""

from datetime import datetime, timezone

from peer_swarm import board_protocol

GLOBAL_ZONE_MAX_BYTES = 4096
MODULE_ZONE_MAX_BYTES = 12288
DEFAULT_SNAPSHOT_MAX_BYTES = 16384
SNAPSHOT_MERGE_LIMIT = 10
SNAPSHOT_FAIL_LIMIT = 10
SNAPSHOT_CLAIM_LIMIT = 200
SNAPSHOT_SUGGESTION_LIMIT = 100
SNAPSHOT_FACT_LIMIT = 200
SNAPSHOT_FOCUS_LIMIT = 120
LINE_LIMIT = 200

# Fields a `focusScopes` prefix can match against, in priority order of specificity.
_FOCUS_FIELDS = ("scope", "anchor", "branch", "target")


def _utcnow():
    return datetime.now(timezone.utc)


def _clip(text, limit=LINE_LIMIT):
    text = " ".join((text if isinstance(text, str) else "").split())
    if len(text) <= limit:
        return text
    return text[: max(0, limit - 1)].rstrip() + "…"


def protocol_view(post):
    """One wire post -> the dict shape `board_protocol` classifies.

    `ref` becomes `postId` (the client-side mapping the §4.2 gate requires), `author`
    stays `author` — `board_protocol.author_of` reads it as the third fallback.
    """
    return {
        "postId": post.get("ref"),
        "seq": post.get("seq"),
        "author": post.get("author"),
        "title": post.get("title"),
        "tags": post.get("tags"),
        "body": post.get("body"),
        "createdAt": post.get("createdAt"),
    }


def classify_trial(posts, *, now=None):
    """(records, counts) for a trial's wire posts, in seq order."""
    records, counts = board_protocol.classify_all(
        [protocol_view(post) for post in posts])
    records.sort(key=lambda record: (board_protocol.post_seq(record),
                                     board_protocol.post_id(record)))
    return records, counts


def verdict_records(verdicts):
    """Store verdict rows -> the record shape `merge_verdicts`/`_merge_line` read."""
    return [row for row in (verdicts or ()) if isinstance(row, dict)]


def _claim_branches(record, by_author):
    """Mirror of `board_protocol._claim_branches` (private there; replicated so this
    module never reaches into another package's underscore surface)."""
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


def inactive_claim_reasons(records, *, now=None, merge_records=None):
    """{postId: "ttl"|"retire"|"merge_ok"} for `ok` claims that are no longer active.

    Same release semantics as `board_protocol.active_claims`, kept here so the expire
    endpoint and the `active_only` filter share one computation and one reason string.
    """
    now = now or _utcnow()
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    verdicts = board_protocol.merge_verdicts(merge_records)
    by_author = {}
    for record in records:
        by_author.setdefault(record["author"], []).append(record)
    retired_after = {}
    for record in records:
        if record["kind"] == "retire" and record["status"] == "ok":
            retired_after.setdefault(record["author"], []).append(record["seq"])

    inactive = {}
    for record in records:
        if record["kind"] != "claim" or record["status"] != "ok":
            continue
        expires = board_protocol.claim_expires_at(record)
        if expires is not None and now >= expires:
            inactive[record["postId"]] = "ttl"
            continue
        author = record["author"]
        if author and any(seq > record["seq"]
                          for seq in retired_after.get(author, ())):
            inactive[record["postId"]] = "retire"
            continue
        branches = _claim_branches(record, by_author)
        if branches and any(verdicts.get(branch) == "merge_ok" for branch in branches):
            inactive[record["postId"]] = "merge_ok"
    return inactive


_MERGE_RESULTS = ("merge_ok", "merge_conflict", "merge_fail")


def _merge_branch(record):
    return str(record.get("branch") or record.get("sourceBranch")
               or record.get("source_branch") or "").strip()


def _merge_result(record):
    return str(record.get("result") or record.get("outcome")
               or record.get("verdict") or record.get("status") or "").strip()


def _merge_line(record):
    result = _merge_result(record)
    branch = _merge_branch(record)
    sha = (record.get("headSha") or record.get("head_sha") or "").strip()
    at = (record.get("at") or record.get("finishedAt") or "").strip()
    parts = [result or "unknown"]
    if branch:
        parts.append("branch=" + branch)
    if sha:
        parts.append("sha=" + sha[:12])
    if at:
        parts.append("at=" + at)
    return "- " + " ".join(parts)


def _focus_match(record, prefixes):
    """True when any focus field value starts with a normalized focus prefix."""
    if not prefixes:
        return False
    normalized = []
    for prefix in prefixes:
        text = " ".join(str(prefix).lower().split())
        if text:
            normalized.append(text)
    if not normalized:
        return False
    for key in _FOCUS_FIELDS:
        value = " ".join(str(record["fields"].get(key, "")).lower().split())
        if not value:
            continue
        for prefix in normalized:
            if value.startswith(prefix):
                return True
    return False


def _fold_fail_groups(records):
    """Fail fold groups ranked hottest-first: frequency, then most recent seq.

    The global zone's whole job is surfacing the anchors hurting the most Workers
    right now — oldest-first ordering buried the hot ones under stale noise
    (mentor M1 r1).
    """
    fold_groups = board_protocol._fold_groups(records)  # noqa: SLF001
    return sorted(
        (group for group in fold_groups.values()
         if group[0]["kind"] == "fail"),
        key=lambda group: (-len(group), -max(r["seq"] for r in group),
                           group[0]["postId"]))


def _global_entries(*, trial_id, records, counts, verdicts, main_head,
                    generation, now, fail_groups):
    """Zone A candidates: header, recent merges, top folded fails, totals."""
    entries = []
    meta = ["trial=%s" % _clip(trial_id, 80),
            "main=%s" % (_clip(main_head, 12) if main_head else "unknown"),
            "at=%s" % now.isoformat()]
    if generation is not None:
        meta.insert(1, "gen=%s" % generation)
    entries.append(["# peer board snapshot (remote)", " ".join(meta)])

    merges = [row for row in (verdicts or ())
              if isinstance(row, dict) and _merge_result(row) in _MERGE_RESULTS]
    recent = merges[-SNAPSHOT_MERGE_LIMIT:]
    if recent:
        lines = ["## merges (last %d)" % len(recent)]
        lines += [_merge_line(row) for row in recent]
        entries.append(lines)

    answered = board_protocol.answered_suggestion_ids(records)
    claims = board_protocol.active_claims(records, now=now, merge_records=verdicts)
    if fail_groups:
        lines = ["## global fails (top %d)" % min(len(fail_groups), SNAPSHOT_FAIL_LIMIT)]
        for group in fail_groups[:SNAPSHOT_FAIL_LIMIT]:
            canonical = group[0]
            count = len(group)
            suffix = " (x%d)" % count if count > 1 else ""
            lines.append("- %s fail repro=%s anchor=%s by %s seq=%d%s" % (
                canonical["postId"],
                _clip(canonical["fields"].get("repro", ""), 80),
                _clip(canonical["fields"].get("anchor", ""), 80),
                canonical["author"] or "?", canonical["seq"], suffix))
        entries.append(lines)

    pending = sum(1 for record in records
                  if record["kind"] == "suggestion" and record["status"] == "ok"
                  and record["postId"] and record["postId"] not in answered)
    entries.append(["## totals",
                    "- posts=%d active_claims=%d unanswered_suggestions=%d"
                    " malformed=%d demoted=%d" % (
                        len(records), len(claims), pending,
                        counts.get("malformed", 0), counts.get("demoted", 0))])
    return entries


def _claim_entry(record, now):
    fields = record["fields"]
    expires = board_protocol.claim_expires_at(record)
    left = ""
    if expires is not None:
        remaining = expires - now
        left = " left=%dm" % max(0, int(remaining.total_seconds() // 60))
    branch = fields.get("branch", "").strip()
    return ("- %s scope=%s ttl=%s%s%s by %s seq=%d%s" % (
        record["postId"], _clip(fields.get("scope", ""), 120),
        fields.get("ttl", "") or "60", left,
        (" branch=" + branch) if branch else "",
        record["author"] or "?", record["seq"],
        (" | " + _clip(record["title"], 80)) if record["title"] else ""))


def _suggestion_entry(record):
    fields = record["fields"]
    return ("- %s target=%s change=%s evidence=%s by %s seq=%d%s" % (
        record["postId"], _clip(fields.get("target", ""), 80),
        _clip(fields.get("change", ""), 120),
        _clip(fields.get("evidence", ""), 80),
        record["author"] or "?", record["seq"],
        (" | " + _clip(record["title"], 80)) if record["title"] else ""))


def _fact_entry(canonical, count):
    suffix = " (x%d)" % count if count > 1 else ""
    return ("- %s %s anchor=%s by %s seq=%d%s" % (
        canonical["postId"], canonical["kind"],
        _clip(canonical["fields"].get("anchor", ""), 80),
        canonical["author"] or "?", canonical["seq"], suffix))


def _fail_entry(canonical, count):
    suffix = " (x%d)" % count if count > 1 else ""
    return ("- %s fail repro=%s anchor=%s by %s seq=%d%s" % (
        canonical["postId"],
        _clip(canonical["fields"].get("repro", ""), 80),
        _clip(canonical["fields"].get("anchor", ""), 80),
        canonical["author"] or "?", canonical["seq"], suffix))


def _module_entries(*, records, verdicts, focus_scopes, now, fail_groups,
                    shown_fail_ids):
    """Zone B candidates: a cross-kind focus section, then the unfocused tail.

    `focusScopes` is a *priority*, not a per-kind filter: every kind — claims,
    suggestions, folded facts and focused hot fails — competes in one focus
    section ordered by most-recent seq, so a scoped Worker never has to read past
    200 unfocused claims to reach its own module's facts (mentor M1 r1). What
    remains is emitted kind-by-kind, most-recent first.
    """
    entries = []
    answered = board_protocol.answered_suggestion_ids(records)
    claims = board_protocol.active_claims(records, now=now, merge_records=verdicts)
    prefixes = [scope for scope in (focus_scopes or ()) if str(scope).strip()]

    fold_groups = board_protocol._fold_groups(records)  # noqa: SLF001
    fact_groups = [(group[0], len(group)) for _key, group in fold_groups.items()
                   if group[0]["kind"] != "fail"]
    pending_all = [record for record in records
                   if record["kind"] == "suggestion" and record["status"] == "ok"
                   and record["postId"] and record["postId"] not in answered]

    focus_items = []  # (-seq, kind, line)

    def collect(kind, record, line):
        if _focus_match(record, prefixes):
            focus_items.append((-int(record["seq"] or 0), kind, line))

    for record in claims:
        collect("claim", record, _claim_entry(record, now))
    for record in pending_all:
        collect("suggestion", record, _suggestion_entry(record))
    for canonical, count in fact_groups:
        collect(canonical["kind"], canonical, _fact_entry(canonical, count))
    for group in fail_groups:
        canonical = group[0]
        if canonical["postId"] not in shown_fail_ids:
            collect("fail", canonical, _fail_entry(canonical, len(group)))

    if prefixes and focus_items:
        focus_items.sort()
        focus_items = focus_items[:SNAPSHOT_FOCUS_LIMIT]
        lines = ["## focus (%s)" % ", ".join(prefixes)]
        for _neg_seq, kind, line in focus_items:
            lines.append("- %s %s" % (kind, line[2:]))
        entries.append(lines)
    focused_ids = {line.split()[1] for _n, _k, line in focus_items}

    def unfocused(record):
        return record["postId"] not in focused_ids \
            and not _focus_match(record, prefixes)

    rest_claims = sorted(
        (record for record in claims if unfocused(record)),
        key=lambda record: (-record["seq"], record["postId"]))
    claim_lines = ["## active claims"]
    for record in rest_claims[:SNAPSHOT_CLAIM_LIMIT]:
        claim_lines.append(_claim_entry(record, now))
    if len(claim_lines) > 1:
        entries.append(claim_lines)

    rest_pending = sorted(
        (record for record in pending_all if unfocused(record)),
        key=lambda record: (-record["seq"], record["postId"]))
    if rest_pending:
        lines = ["## unanswered suggestions"]
        for record in rest_pending[:SNAPSHOT_SUGGESTION_LIMIT]:
            lines.append(_suggestion_entry(record))
        entries.append(lines)

    rest_facts = sorted(
        ((canonical, count) for canonical, count in fact_groups
         if unfocused(canonical)),
        key=lambda item: (-item[0]["seq"], item[0]["postId"]))
    rest_facts = rest_facts[:SNAPSHOT_FACT_LIMIT]
    if rest_facts:
        lines = ["## key facts"]
        for canonical, count in rest_facts:
            lines.append(_fact_entry(canonical, count))
        entries.append(lines)
    return entries


def _pack(entries, max_bytes):
    """Greedy whole-line pack under `max_bytes`; returns (text, dropped_count).

    Same contract as `board_protocol._pack` but zone-scoped: a line that does not fit
    is skipped (a shorter later line may still fit), and when anything was dropped a
    truncation footer is reserved and the pack redone once.
    """
    footer = "\n(snapshot truncated)\n"
    footer_bytes = len(footer.encode("utf-8"))

    def attempt(budget):
        out, dropped, used = [], 0, 0
        for lines in entries:
            kept = []
            tentative = used
            for line in lines:
                size = len((line + "\n").encode("utf-8"))
                if tentative + size <= budget:
                    kept.append(line)
                    tentative += size
                else:
                    dropped += 1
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
        dropped = 1
    return text, dropped


def compile_trial_snapshot(*, trial_id, posts, verdicts, focus_scopes=(),
                           max_bytes=DEFAULT_SNAPSHOT_MAX_BYTES,
                           main_head=None, generation=None, now=None):
    """The two-level snapshot text plus its byte accounting.

    Returns {"snapshot", "bytes", "truncated", "globalBytes", "moduleBytes"};
    `bytes` never exceeds `max_bytes` UTF-8 bytes.
    """
    max_bytes = int(max_bytes)
    if max_bytes <= 0:
        return {"snapshot": "", "bytes": 0, "truncated": False,
                "globalBytes": 0, "moduleBytes": 0}
    now = now or _utcnow()
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    records, counts = classify_trial(posts or [], now=now)
    merge_records = verdict_records(verdicts)
    fail_groups = _fold_fail_groups(records)

    global_cap = min(GLOBAL_ZONE_MAX_BYTES, max(256, max_bytes // 4))
    global_entries = _global_entries(
        trial_id=trial_id, records=records, counts=counts, verdicts=merge_records,
        main_head=main_head, generation=generation, now=now,
        fail_groups=fail_groups)
    global_text, global_dropped = _pack(global_entries, global_cap)
    global_bytes = len(global_text.encode("utf-8"))
    shown_fail_ids = {group[0]["postId"]
                      for group in fail_groups[:SNAPSHOT_FAIL_LIMIT]}

    module_cap = min(MODULE_ZONE_MAX_BYTES, max(0, max_bytes - global_bytes))
    module_entries = _module_entries(
        records=records, verdicts=merge_records, focus_scopes=focus_scopes, now=now,
        fail_groups=fail_groups, shown_fail_ids=shown_fail_ids)
    module_text, module_dropped = _pack(module_entries, module_cap)
    module_bytes = len(module_text.encode("utf-8"))

    snapshot = global_text
    if module_text:
        snapshot += ("\n" if not snapshot.endswith("\n") else "") + module_text
    encoded = snapshot.encode("utf-8")
    truncated = bool(global_dropped or module_dropped)
    if len(encoded) > max_bytes:  # defensive hard guarantee
        snapshot = encoded[:max_bytes].decode("utf-8", errors="ignore")
        encoded = snapshot.encode("utf-8")
        truncated = True
    return {"snapshot": snapshot, "bytes": len(encoded), "truncated": truncated,
            "globalBytes": global_bytes, "moduleBytes": module_bytes}
