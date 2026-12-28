"""Pre-release usage capture: provisional by construction, unknown when no source is configured.

M0 §7.2 froze the only documented pre-release window (`worker-usage-preserve`): a settled Dispatch,
an owned and not-yet-released terminal resource, a matching binding, and the configured provider
(today `trae`). The Runner calls that helper **before** release and never writes a second snapshot
over the first.

Two rules are enforced here rather than in prose:

* the receipt is always `final: false` — a pre-stop snapshot is not the final usage, and the Runner
  documents that its own number may stop changing before the provider does;
* a provider the helper cannot read is `coverage: "unknown"`, never `0` and never inferred from
  bytes or logs.

M4a adds the second half of the frozen `usage` contract (`tokens: int | None`, `coverage:
"exact" | "partial" | "unknown"`): `session_usage` parses a backend's own session usage record —
Claude Code transcript JSONL, a Codex rollout through the reviewed `swarm_ledger.codex` scanner,
or a normalized record document — and `capture_pre_release` accepts an operator-pinned
`usageRecord` for providers the preserve helper does not cover. A record that cannot be read is a
gap, never a fabricated counter; `summary` sums only validated integers and downgrades coverage
rather than inventing a total.
"""

import json
import subprocess
import sys
from pathlib import Path

from coordinator_io import file_ref, now, publish_new
from swarm_ledger.codex import scan as codex_scan
from swarm_ledger.ledger import token_counts

PRESERVE_SCRIPT = Path(__file__).resolve().parent.parent / "worker_usage_preserve.py"
SUPPORTED_PROVIDERS = ("trae",)
# Providers with a session-usage record parser. `normalized` is the bench-meter / exported-record
# form: the document itself attests the counters, so its declared coverage is kept verbatim.
SESSION_USAGE_PROVIDERS = ("claude", "claude-code", "codex", "normalized")
# Frozen M0 contract (`peer-long-horizon` README §4.1.1): the only coverage arms a usage summary may
# carry. Anything else is `unknown`, never a guessed token count.
USAGE_COVERAGE = ("exact", "partial", "unknown")


def coverage_or_unknown(value):
    return value if value in USAGE_COVERAGE else "unknown"


def configured(config):
    """The deployment has to name a binding; nothing here guesses a provider or a session."""
    return bool(config and config.get("binding") and config.get("bindingSha256")
                and config.get("runtimeId"))


def _record_configured(config):
    return bool(config and config.get("usageRecord"))


def _token_int(value):
    """A validated counter: a real non-negative int, never a bool and never a guess."""
    return value if type(value) is int and value >= 0 else None


def _counts_total(counts):
    """`token_counts` semantics (input + output, cache inside input) -> one int or None."""
    try:
        return token_counts(counts).get("total_tokens")
    except Exception:  # noqa: BLE001 - an unreadable counter set is a gap, not a crash
        return None


def _normalized_total(document):
    """A normalized record's total: an explicit `total_tokens` wins, else input+output."""
    if not isinstance(document, dict):
        return None
    explicit = _token_int(document.get("total_tokens"))
    if explicit is not None:
        return explicit
    tokens = document.get("tokens")
    if _token_int(tokens) is not None:
        return tokens
    if isinstance(tokens, dict):
        nested = _token_int(tokens.get("total_tokens"))
        return nested if nested is not None else _counts_total(tokens)
    return None


def _scan_claude_jsonl(path):
    """Sum assistant `message.usage` counters across a Claude Code transcript.

    Claude records cache creation/read separately from `input_tokens`, so the session total is the
    sum of all four counters. A malformed line or a present-but-invalid counter downgrades the
    result to `partial`; a transcript with no assistant usage at all is `unknown`.
    """
    fields = (("input_tokens", "input_tokens"), ("output_tokens", "output_tokens"),
              ("cache_read_tokens", "cache_read_input_tokens"),
              ("cache_write_tokens", "cache_creation_input_tokens"))
    totals = {key: 0 for key, _ in fields}
    seen = False
    warnings = set()
    source_hash = None
    try:
        import hashlib
        raw = Path(path).read_bytes()
        source_hash = hashlib.sha256(raw).hexdigest()
        lines = raw.decode("utf-8", "replace").splitlines()
    except OSError:
        return {"tokens": None, "coverage": "unknown", "gaps": ["usage_record_unreadable"]}
    for line in lines:
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except ValueError:
            warnings.add("malformed_record")
            continue
        if not isinstance(record, dict) or record.get("type") != "assistant":
            continue
        message = record.get("message")
        usage = message.get("usage") if isinstance(message, dict) else None
        if not isinstance(usage, dict) or not any(source in usage for _, source in fields):
            warnings.add("missing_usage_payload")
            continue
        counted = False
        for key, source in fields:
            if source not in usage:
                continue
            value = _token_int(usage.get(source))
            if value is None:
                warnings.add("invalid_usage_counter")
            else:
                totals[key] += value
                counted = True
        seen = seen or counted
    if not seen:
        return {"tokens": None, "coverage": "unknown",
                "gaps": sorted(warnings | {"no_usage_records"}),
                "source": "claude-jsonl:sha256:" + source_hash}
    total = sum(totals.values())
    gaps = sorted(warnings)
    return {"tokens": total,
            "coverage": "partial" if gaps else "exact",
            "gaps": gaps, "source": "claude-jsonl:sha256:" + source_hash}


def _scan_normalized(path):
    try:
        document = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError):
        return {"tokens": None, "coverage": "unknown", "gaps": ["usage_record_unreadable"]}
    total = _normalized_total(document)
    if total is None:
        return {"tokens": None, "coverage": "unknown", "gaps": ["usage_record_unparsable"]}
    coverage = coverage_or_unknown(document.get("coverage", "exact")) \
        if isinstance(document, dict) else "exact"
    if coverage == "unknown":
        total = None
    return {"tokens": total, "coverage": coverage, "gaps": [], "source": "normalized-record"}


def session_usage(provider, path, *, session_id=None, since=None, until=None):
    """Parse one backend's session usage record into the frozen `tokens`/`coverage` shape.

    Never raises for a record-side failure: an unreadable, unparseable or unsupported source is
    `coverage: "unknown"` with a named gap, and a missing counter stays `None`, never `0`.
    """
    provider = provider if isinstance(provider, str) else ""
    if provider not in SESSION_USAGE_PROVIDERS:
        return {"provider": provider, "tokens": None, "coverage": "unknown",
                "gaps": ["usage_provider_not_covered"], "source": None}
    if provider == "codex":
        if not (session_id and since and until):
            return {"provider": provider, "tokens": None, "coverage": "unknown",
                    "gaps": ["usage_window_unspecified"], "source": None}
        try:
            result = codex_scan(str(path), session_id, since, until)
        except Exception:  # noqa: BLE001 - a scanner refusal is a coverage gap
            return {"provider": provider, "tokens": None, "coverage": "unknown",
                    "gaps": ["usage_record_unparsable"], "source": None}
        counts = result.get("tokens") if isinstance(result.get("tokens"), dict) else {}
        total = _counts_total(counts)
        complete = result.get("complete") is True
        coverage = "exact" if complete and total is not None else \
            ("partial" if total is not None else "unknown")
        return {"provider": provider, "tokens": total, "coverage": coverage,
                "gaps": list(result.get("warnings") or []), "source": result.get("source")}
    if provider in ("claude", "claude-code"):
        result = _scan_claude_jsonl(path)
        result["provider"] = provider
        return result
    result = _scan_normalized(path)
    result["provider"] = provider
    return result


def tokens_from_sample(sample):
    """A preserve/ledger sample's normalized total, or None when its counters are unverified."""
    if not isinstance(sample, dict):
        return None
    tokens = sample.get("tokens")
    if isinstance(tokens, dict) and tokens:
        return _counts_total(tokens)
    return None


def _receipt_tokens(output_path, provider):
    """Best-effort token read-back of the receipt the preserve helper just published."""
    try:
        receipt = json.loads(Path(output_path).read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError):
        return None
    evidence = receipt.get("evidence") if isinstance(receipt, dict) else None
    sample = evidence.get("sample") if isinstance(evidence, dict) else None
    return tokens_from_sample(sample)


def _capture_record(*, output_path, config, provider, session_usage_fn=None):
    """Scan an operator-pinned session usage record and publish an immutable receipt for it."""
    scan = session_usage_fn or session_usage
    try:
        result = scan(provider, config["usageRecord"],
                      session_id=config.get("sessionId"), since=config.get("usageSince"),
                      until=config.get("usageUntil"))
    except Exception:  # noqa: BLE001 - the record path must not take the Runner down
        result = {"tokens": None, "coverage": "unknown",
                  "gaps": ["usage_capture_failed"], "source": None}
    coverage = coverage_or_unknown(result.get("coverage"))
    tokens = _token_int(result.get("tokens")) if coverage != "unknown" else None
    gaps = list(result.get("gaps") or [])
    observed_at = now()
    receipt = {"schema_version": 1, "kind": "peer_session_usage_record",
               "provider": provider, "source": result.get("source"),
               "tokens": tokens, "coverage": coverage, "gaps": gaps,
               "final": False, "usage_imported": False, "release_performed": False,
               "observedAt": observed_at}
    try:
        output = Path(output_path)
        publish_new(output, receipt)
        ref = file_ref(output)
    except Exception:  # noqa: BLE001 - an unpublished receipt is a failed capture, not a guess
        return {"final": False, "coverage": "unknown", "state": "failed",
                "receipt": None, "tokens": None, "gaps": ["usage_capture_failed"],
                "provider": provider, "observedAt": observed_at}
    return {"final": False, "coverage": coverage, "state": "recorded",
            "receipt": ref, "tokens": tokens, "gaps": gaps,
            "provider": provider, "observedAt": observed_at}


def capture_pre_release(*, run_id, dispatch_id, output_path, config, preserve=None,
                        timeout=60.0, session_usage_fn=None):
    """Return `{final, coverage, receipt, gaps}`; never raises for a provider-side failure."""
    config = config or {}
    provider = config.get("provider")
    if configured(config) and provider in SUPPORTED_PROVIDERS:
        output = Path(output_path)
        preserve = preserve or _run_preserve
        result, error = preserve(config, run_id, dispatch_id, output, timeout)
        if error is not None:
            return {"final": False, "coverage": "unknown", "state": "failed",
                    "receipt": None, "tokens": None, "gaps": ["usage_capture_failed"],
                    "error": error, "provider": provider}
        coverage = coverage_or_unknown(result.get("coverage", "unknown"))
        tokens = _receipt_tokens(output, provider)
        if coverage == "unknown":
            tokens = None
        return {"final": False, "coverage": coverage,
                "state": result.get("state", "preserved_partial"),
                "receipt": result.get("receipt"), "tokens": tokens,
                "gaps": list(result.get("gaps") or []),
                "observedAt": result.get("observedAt"), "provider": provider}
    if _record_configured(config):
        return _capture_record(output_path=output_path, config=config, provider=provider,
                               session_usage_fn=session_usage_fn)
    if configured(config):
        # Naming an unsupported provider is a coverage gap, not a token count.
        return {"final": False, "coverage": "unknown", "state": "unavailable",
                "receipt": None, "tokens": None, "gaps": ["usage_provider_not_covered"],
                "provider": provider}
    return {"final": False, "coverage": "unknown", "state": "unavailable",
            "receipt": None, "tokens": None, "gaps": ["usage_source_unavailable"]}


def _run_preserve(config, run_id, dispatch_id, output, timeout):
    argv = [sys.executable, str(PRESERVE_SCRIPT),
            "--cli", str(config.get("cli") or "orca"),
            "--runtime-id", str(config["runtimeId"]),
            "--run", str(run_id), "--dispatch", str(dispatch_id),
            "--binding", str(config["binding"]),
            "--binding-sha256", str(config["bindingSha256"]),
            "--output", str(output)]
    try:
        completed = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        return None, "timeout"
    except OSError as error:
        return None, "spawn_failed:" + str(error)
    if completed.returncode != 0:
        return None, (completed.stderr.decode("utf-8", "replace") or "nonzero_exit")[:1000]
    try:
        return json.loads(completed.stdout.decode("utf-8")), None
    except ValueError:
        return None, "unparsable_receipt"


def accumulate(records):
    """Sum per-generation usage rows into one member total without inventing coverage.

    Only validated integer `tokens` on non-`unknown` rows count; the sum of known rows is a lower
    bound whenever any row is `partial` or `unknown`, so the result is `partial` unless every row
    was `exact`. Nothing known means `unknown` and `tokens: None` — never `0`.
    """
    rows = [row for row in (records or []) if isinstance(row, dict)]
    gaps = []
    for row in rows:
        for gap in row.get("gaps") or []:
            if gap not in gaps:
                gaps.append(gap)
    known = [row["tokens"] for row in rows
             if coverage_or_unknown(row.get("coverage")) != "unknown"
             and _token_int(row.get("tokens")) is not None]
    if not known:
        return {"tokens": None, "coverage": "unknown", "gaps": gaps}
    coverage = "exact" if rows and all(
        coverage_or_unknown(row.get("coverage")) == "exact"
        and _token_int(row.get("tokens")) is not None for row in rows) else "partial"
    return {"tokens": sum(known), "coverage": coverage, "gaps": gaps}


def summary(members):
    """Trial-level usage block: unknown stays `null`, and no member sum is invented.

    A member value may be one capture record or a list of per-generation records; the list form is
    folded by `accumulate` and keeps every generation's receipt so a non-null `tokens` always has
    receipt evidence behind it.
    """
    rows = {}
    unknown = []
    for member_id, record in members.items():
        if isinstance(record, list):
            # Same rule as the single-record path, applied per generation first: a row without a
            # receipt or with `unknown` coverage contributes nothing, so its count is never summed.
            normalized = []
            for generation in record:
                if not isinstance(generation, dict):
                    continue
                generation_coverage = coverage_or_unknown(generation.get("coverage"))
                usable = bool(generation.get("receipt")) and generation_coverage != "unknown"
                normalized.append({
                    "coverage": generation_coverage if usable else "unknown",
                    "tokens": _token_int(generation.get("tokens")) if usable else None,
                    "receipt": generation.get("receipt"),
                    "gaps": list(generation.get("gaps") or [])})
            accumulated = accumulate(normalized)
            receipts = [row["receipt"] for row in normalized
                        if row["coverage"] != "unknown" and row.get("receipt")]
            tokens = accumulated["tokens"] if receipts else None
            rows[member_id] = {"final": False, "coverage": accumulated["coverage"],
                               "tokens": tokens, "receipt": receipts or None,
                               "gaps": list(accumulated["gaps"])}
            if accumulated["coverage"] == "unknown":
                unknown.append(member_id)
            continue
        receipt = record or {}
        coverage = coverage_or_unknown(receipt.get("coverage"))
        if not receipt or coverage == "unknown" or not receipt.get("receipt"):
            unknown.append(member_id)
            rows[member_id] = {"final": False, "coverage": "unknown",
                               "tokens": None, "receipt": None,
                               "gaps": list(receipt.get("gaps") or [])}
            continue
        tokens = _token_int(receipt.get("tokens")) \
            if coverage != "unknown" and receipt.get("receipt") else None
        rows[member_id] = {"final": False, "coverage": coverage,
                           "tokens": tokens, "receipt": receipt.get("receipt"),
                           "gaps": list(receipt.get("gaps") or [])}
    return {"final": False, "source": "worker_usage_preserve", "members": rows,
            "unknownMembers": sorted(unknown),
            "note": "pre-release snapshots; a missing counter is null, never 0"}
