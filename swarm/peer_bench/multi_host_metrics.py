"""Multi-host Peer Swarm metrics aggregation and Pareto report (issue #667 / C4).

Consumes the D-level producer formats only:

* `peer_trial_generations` documents (`generations.v1.json`) per node;
* the Merge Train `integrator.jsonl` journal;
* Board protocol posts plus explicit snapshot request records;
* Model Proxy metering JSONL records deduplicated by `usageId`;
* actual `peer-bench-replay` report documents for the frozen-main ladder.

Honesty rules carried over from `peer_bench.replay` and `peer_swarm.usage`:
missing token coverage is `unknown`/`null`, never `0`; the integrator's
`cumulativeUsageSnapshot` is a checkpoint, not an additive counter; proxy
metering is authoritative when present so generations and proxy rows are never
summed together; HTTP 200 snapshot responses are reported as *success*, while a
cache-hit rate is emitted only when producers supply explicit `cacheHit` bits.
"""

import argparse
import hashlib
import json
import math
import os
import re
from pathlib import Path

from coordinator_io import canonical, timestamp, write_new

from peer_swarm import board_protocol
from peer_swarm.errors import Refusal, refuse
from peer_swarm.usage import coverage_or_unknown

from .replay import ARMS as REPLAY_ARMS

SCHEMA_VERSION = 1
INPUT_KIND = "peer_multi_host_metrics_input"
REPORT_KIND = "peer_multi_host_metrics_report"
REPORT_NAME = "multi-host-metrics-report.json"
MANIFEST_NAME = "manifest.json"
EVIDENCE_KIND = "peer_multi_host_metrics_evidence"
_COVERAGE = ("exact", "partial", "unknown")
_MERGE_TYPES = (
    "merge_ok", "merge_conflict", "merge_fail", "patch_summary_enqueued",
    "patch_summary_skipped", "rejected_scope_violation",
    "rejected_missing_evidence",
)
_SHA_RE = re.compile(r"^[0-9a-fA-F]{4,64}$")


def _invalid(field, reason, **details):
    refuse("peer_multi_host_metrics_input_invalid", field=field,
           reason=reason, **details)


def _read_json(path, *, field):
    try:
        raw = Path(path).read_bytes()
    except OSError as error:
        raise Refusal("peer_multi_host_metrics_input_unreadable", field=field,
                      path=str(path), reason=type(error).__name__) from None
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise Refusal("peer_multi_host_metrics_input_invalid", field=field,
                      reason="not_json") from None


def _read_jsonl(path, *, field):
    try:
        raw = Path(path).read_bytes()
    except OSError as error:
        raise Refusal("peer_multi_host_metrics_input_unreadable", field=field,
                      path=str(path), reason=type(error).__name__) from None
    records, malformed = [], 0
    for line in raw.decode("utf-8", "replace").splitlines():
        if not line.strip():
            continue
        try:
            document = json.loads(line)
        except json.JSONDecodeError:
            malformed += 1
            continue
        if isinstance(document, dict):
            records.append(document)
        else:
            malformed += 1
    return records, malformed


def _sha256_file(path):
    digestor = hashlib.sha256()
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            digestor.update(chunk)
    return digestor.hexdigest()


def _sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def _parse_time(value):
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        return timestamp(value)
    except (ValueError, TypeError):
        return None


def _finite(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(float(value)):
        return None
    return float(value)


def _token_int(value):
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return None
    return value


def _normalize_usage(snapshot):
    snapshot = snapshot if isinstance(snapshot, dict) else None
    tokens = None
    coverage = "unknown"
    if snapshot is not None:
        raw = snapshot.get("tokens")
        if isinstance(raw, int) and not isinstance(raw, bool) and raw >= 0:
            tokens = raw
        raw_coverage = snapshot.get("coverage")
        if isinstance(raw_coverage, str) and raw_coverage in _COVERAGE:
            coverage = raw_coverage
    return {"tokens": tokens, "coverage": coverage,
            "snapshot": snapshot}


def _point_usage(point):
    tokens = _token_int(point.get("tokens"))
    coverage = coverage_or_unknown(point.get("coverage"))
    return tokens, coverage


def _ratio(numerator, denominator):
    if not denominator:
        return None
    return round(numerator / denominator, 6)


def _merge_section(records, malformed, window):
    counts = {kind: 0 for kind in _MERGE_TYPES}
    other = 0
    merge_ok = []
    for record in records:
        kind = record.get("type")
        if kind in counts:
            counts[kind] += 1
        else:
            other += 1
        if kind == "merge_ok":
            merge_ok.append(record)

    parsed = []
    for record in merge_ok:
        moment = _parse_time(record.get("observedAt"))
        parsed.append((moment, record))
    valid_times = [moment for moment, _ in parsed if moment is not None]

    win_start = win_end = None
    if window is not None:
        win_start = _parse_time(window.get("startedAt"))
        win_end = _parse_time(window.get("finishedAt"))
        if win_start is None or win_end is None or win_end <= win_start:
            _invalid("window", "invalid_window")
        in_window = [record for moment, record in parsed
                     if moment is not None and win_start <= moment <= win_end]
        hours = (win_end - win_start).total_seconds() / 3600.0
        origin = {"startedAt": window.get("startedAt"),
                  "finishedAt": window.get("finishedAt")}
    else:
        in_window = [record for _, record in parsed]
        if valid_times:
            start, end = min(valid_times), max(valid_times)
            hours = (end - start).total_seconds() / 3600.0
            origin = {"startedAt": min(valid_times).isoformat(),
                      "finishedAt": max(valid_times).isoformat(),
                      "derivedFrom": "merge_ok.observedAt"}
        else:
            hours = None
            origin = None
    merges_per_hour = None
    if hours is not None and hours > 0:
        merges_per_hour = round(len(in_window) / hours, 6)

    batch_tips = {record.get("batchTipSha") for record in merge_ok
                  if isinstance(record.get("batchTipSha"), str)
                  and record.get("batchTipSha")}
    if batch_tips:
        successful_batches = len(batch_tips)
        batch_basis = "unique_batch_tip_sha"
    else:
        successful_batches = len(merge_ok)
        batch_basis = "merge_ok_records_without_batch_tip_sha"
    failed_verify = sum(1 for record in records
                        if record.get("type") == "merge_fail")
    attempts = successful_batches + failed_verify
    durations = []
    for record in records:
        if record.get("type") != "merge_fail":
            continue
        value = _finite(record.get("verifyDurationMs"))
        if value is not None and value >= 0:
            durations.append(value)
    bisection_proxy = {
        "failedVerificationRecords": failed_verify,
        "durationSamples": len(durations),
        "verifyDurationMsTotal": (round(sum(durations), 3)
                                  if durations else None),
        "verifyDurationMsMax": (round(max(durations), 3)
                                if durations else None),
        "verifyDurationMsMean": (round(sum(durations) / len(durations), 3)
                                 if durations else None),
        "basis": "failed_verification_verifyDurationMs_proxy_"
                 "actual_bisection_time_unknown_without_explicit_marker",
    }
    dispositions = (counts["merge_ok"] + counts["merge_conflict"]
                    + counts["merge_fail"] + counts["rejected_scope_violation"]
                    + counts["rejected_missing_evidence"])
    latest_usage = None
    for record in merge_ok:
        snapshot = record.get("cumulativeUsageSnapshot")
        if isinstance(snapshot, dict):
            latest_usage = _normalize_usage(snapshot)
    return {
        "recordCounts": {**counts, "other": other,
                         "malformedLines": malformed},
        "window": origin,
        "mergeOkInWindow": len(in_window),
        "windowHours": (round(hours, 6) if hours is not None else None),
        "mergesPerHour": merges_per_hour,
        "batch": {
            "successfulBatches": successful_batches,
            "mergeOkRecords": len(merge_ok),
            "failedVerifyRecords": failed_verify,
            "attemptsProxy": attempts,
            "successRate": _ratio(successful_batches, attempts),
            "basis": batch_basis,
        },
        "bisectionTimeProxy": bisection_proxy,
        "rates": {
            "dispositionDenominator": dispositions,
            "conflictRate": _ratio(counts["merge_conflict"], dispositions),
            "mergeFailRate": _ratio(counts["merge_fail"], dispositions),
            "scopeRejectionRate": _ratio(
                counts["rejected_scope_violation"], dispositions),
            "missingEvidenceRate": _ratio(
                counts["rejected_missing_evidence"], dispositions),
        },
        "latestCumulativeUsageSnapshot": latest_usage,
    }


def _coverage_summary(rows):
    """rows: iterable of usage dicts -> honest exact/partial/unknown rollup."""
    total = 0
    captured = 0
    with_tokens = 0
    tokens = 0
    coverage_counts = {"exact": 0, "partial": 0, "unknown": 0}
    unknown_with_tokens = 0
    for usage in rows:
        total += 1
        if not isinstance(usage, dict):
            coverage_counts["unknown"] += 1
            continue
        if usage.get("captured") is True:
            captured += 1
        coverage = coverage_or_unknown(usage.get("coverage"))
        token_value = _token_int(usage.get("tokens"))
        if coverage in ("exact", "partial") and token_value is not None:
            tokens += token_value
            with_tokens += 1
            coverage_counts[coverage] += 1
        else:
            coverage_counts["unknown"] += 1
            if coverage == "unknown" and token_value is not None:
                unknown_with_tokens += 1
    if total == 0 or captured == 0:
        coverage = "unknown"
    elif captured == total and coverage_counts["exact"] == total:
        coverage = "exact"
    elif coverage_counts["exact"] or coverage_counts["partial"]:
        coverage = "partial"
    else:
        coverage = "unknown"
    return {
        "generations": total, "captured": captured,
        "withTokens": with_tokens, "tokens": tokens if with_tokens else None,
        "coverage": coverage, "coverageCounts": coverage_counts,
        "unknownWithTokens": unknown_with_tokens,
        "uncaptured": total - captured,
    }


def _generations_section(generations):
    nodes = []
    all_rows = []
    for item in generations or []:
        node_id = item.get("nodeId")
        document = item.get("document") or {}
        rows = [row for row in (document.get("generations") or [])
                if isinstance(row, dict)]
        usages = [(row.get("usage") or {}) for row in rows]
        all_rows.extend(usages)
        nodes.append({"nodeId": node_id,
                      "trialId": document.get("trialId"),
                      "planSha256": document.get("planSha256"),
                      "summary": _coverage_summary(usages)})
    combined = _coverage_summary(all_rows)
    combined["nodes"] = len(nodes)
    return {"nodes": nodes, "combined": combined}


def _proxy_section(records, malformed):
    seen = {}
    duplicates = 0
    conflicts = 0
    missing_id = 0
    usage_records = []
    for record in records:
        usage_id = record.get("usageId") or record.get("requestId")
        if not isinstance(usage_id, str) or not usage_id:
            missing_id += 1
            continue
        kind = record.get("type")
        if kind not in (None, "usage", "complete", "metered"):
            continue
        if usage_id in seen:
            duplicates += 1
            previous = seen[usage_id]
            current = _normalize_usage({"tokens": record.get("tokens"),
                                         "coverage": record.get("coverage")})
            if (previous["tokens"], previous["coverage"]) != \
                    (current["tokens"], current["coverage"]):
                conflicts += 1
            continue
        normalized = _normalize_usage({"tokens": record.get("tokens"),
                                        "coverage": record.get("coverage")})
        seen[usage_id] = normalized
        usage_records.append({"usageId": usage_id,
                              "nodeId": record.get("nodeId"),
                              "slotId": record.get("slotId"),
                              "generation": record.get("generation"),
                              "dispatchId": record.get("dispatchId"),
                              "at": record.get("at"), **normalized})
    summary = _coverage_summary([{"captured": True, "tokens": row["tokens"],
                                  "coverage": row["coverage"]}
                                 for row in usage_records])
    downgrade_reasons = []
    if malformed:
        downgrade_reasons.append("malformed_lines")
    if missing_id:
        downgrade_reasons.append("missing_usage_id")
    if conflicts:
        downgrade_reasons.append("conflicting_usage_id")
    if downgrade_reasons:
        summary["coverageIncompleteReasons"] = downgrade_reasons
        if summary["coverage"] == "exact":
            summary["coverage"] = "partial"
            summary["coverageDowngradedFrom"] = "exact"
    summary["records"] = len(records)
    summary["usageRecords"] = len(usage_records)
    summary["duplicateUsageIds"] = duplicates
    summary["conflictingUsageIds"] = conflicts
    summary["missingUsageId"] = missing_id
    summary["malformedLines"] = malformed
    return {"summary": summary, "records": usage_records[:256]}


def _board_post_view(post):
    if not isinstance(post, dict):
        return None
    view = dict(post)
    if view.get("postId") is None and view.get("ref") is not None:
        view["postId"] = view["ref"]
    return view


def _board_section(board):
    board = board or {}
    for key in ("posts", "snapshotRequests", "auditRows"):
        if board.get(key) is not None and not isinstance(board[key], list):
            _invalid("board." + key, "list_required")
    posts = [_board_post_view(post) for post in (board.get("posts") or [])]
    posts = [post for post in posts if post is not None]
    records, counts = board_protocol.classify_all(posts)
    total = len(records)
    noise = _ratio(counts["malformed"] + counts["demoted"], total)
    other = _ratio(counts["other"], total)
    ok = _ratio(counts["ok"], total)

    requests = []
    for item in (board.get("snapshotRequests") or []):
        if isinstance(item, dict):
            requests.append(item)
    if not requests:
        for row in (board.get("auditRows") or []):
            if not isinstance(row, dict):
                continue
            path = str(row.get("path") or "")
            if "/snapshot" in path:
                requests.append({"at": row.get("at"),
                                 "status": row.get("status")})
    request_count = len(requests)
    successes = sum(1 for item in requests
                    if item.get("status") == 200)
    cache_flags = [item.get("cacheHit") for item in requests]
    cache_known = bool(requests) and all(
        isinstance(flag, bool) for flag in cache_flags)
    cache_hits = sum(1 for flag in cache_flags if flag is True)
    latencies = sorted(value for item in requests
                       for value in [_finite(item.get("latencyMs"))]
                       if value is not None and value >= 0)
    p95 = None
    if latencies:
        p95 = latencies[max(0, math.ceil(0.95 * len(latencies)) - 1)]
    gaps = []
    if request_count and not cache_known:
        gaps.append({"code": "snapshot_cache_hit_unknown",
                     "reason": "http_success_is_not_cache_hit_evidence"})
    return {
        "posts": {"total": total, "statusCounts": counts,
                  "okRatio": ok, "otherRatio": other, "noiseRatio": noise,
                  "noiseDefinition": "(malformed+demoted)/posts"},
        "snapshot": {
            "requests": request_count,
            "successes": successes,
            "successRate": _ratio(successes, request_count),
            "successDefinition": "http_200_is_success_not_cache_hit",
            "cacheHitRate": (_ratio(cache_hits, request_count)
                             if cache_known else None),
            "cacheHits": cache_hits if cache_known else None,
            "cacheHitKnown": cache_known,
            "latencyMsP95": p95,
            "latencySamples": len(latencies),
        },
        "gaps": gaps,
    }


def _score_value(point):
    score = _finite(point.get("score"))
    if score is not None:
        return score
    return _finite(point.get("passRate"))


def _dominated_time(points):
    result = {}
    for index, point in enumerate(points):
        if point.get("elapsedSeconds") is None or point.get("score") is None:
            result[index] = None
            continue
        dominated = False
        for other_index, other in enumerate(points):
            if other_index == index:
                continue
            if other.get("elapsedSeconds") is None \
                    or other.get("score") is None:
                continue
            if (other["elapsedSeconds"] <= point["elapsedSeconds"]
                    and other["score"] >= point["score"]
                    and (other["elapsedSeconds"] < point["elapsedSeconds"]
                         or other["score"] > point["score"])):
                dominated = True
                break
        result[index] = dominated
    return result


def _dominated_cost(points, cost_key):
    result = {}
    for index, point in enumerate(points):
        if point.get(cost_key) is None or point.get("score") is None:
            result[index] = None
            continue
        dominated = False
        for other_index, other in enumerate(points):
            if other_index == index:
                continue
            if other.get(cost_key) is None or other.get("score") is None:
                continue
            if (other[cost_key] <= point[cost_key]
                    and other["score"] >= point["score"]
                    and (other[cost_key] < point[cost_key]
                         or other["score"] > point["score"])):
                dominated = True
                break
        result[index] = dominated
    return result


def _frontier(points, indices, key):
    chosen = [points[index] for index in indices
              if points[index].get("dominated_" + key) is False]
    chosen.sort(key=lambda point: (point[key], -point["score"],
                                   point["index"]))
    return [{"series": point["series"], "index": point["index"],
             "newMainSha": point["newMainSha"], "score": point["score"],
             key: point[key]} for point in chosen]


def _replay_series(replay):
    series_out = []
    for item in replay or []:
        document = item.get("document") or {}
        points = []
        moments = []
        for raw in (document.get("points") or []):
            if not isinstance(raw, dict):
                continue
            moment = _parse_time(raw.get("observedAt"))
            if moment is not None:
                moments.append(moment)
            tokens, coverage = _point_usage(raw)
            points.append({
                "index": raw.get("index"),
                "newMainSha": raw.get("newMainSha"),
                "observedAt": raw.get("observedAt"),
                "outcome": raw.get("outcome"),
                "cached": raw.get("cached") is True,
                "baseline": raw.get("baseline") is True,
                "score": _score_value(raw),
                "tokens": tokens, "coverage": coverage,
                "costKnown": tokens is not None
                and coverage in ("exact", "partial"),
                "exactCost": tokens is not None and coverage == "exact",
                "_moment": moment,
            })
        origin = min(moments) if moments else None
        for point in points:
            point["elapsedSeconds"] = (
                round((point["_moment"] - origin).total_seconds(), 3)
                if point["_moment"] is not None and origin is not None else None)
            point.pop("_moment", None)
        scored = [index for index, point in enumerate(points)
                  if point.get("score") is not None]
        time_ok = [index for index in scored
                   if points[index].get("elapsedSeconds") is not None]
        cost_measured = [index for index in scored
                         if points[index].get("costKnown")]
        cost_exact = [index for index in scored
                      if points[index].get("exactCost")]
        time_dom = _dominated_time(points)
        for index, point in enumerate(points):
            point["series"] = item.get("series")
            point["arm"] = document.get("arm")
            point["costTokens"] = (point["tokens"]
                                   if point.get("costKnown") else None)
            point["exactCostTokens"] = (point["tokens"]
                                        if point.get("exactCost") else None)
            point["dominated_elapsedSeconds"] = time_dom.get(index)
        cost_dom = _dominated_cost(points, "costTokens")
        cost_exact_dom = _dominated_cost(points, "exactCostTokens")
        for index, point in enumerate(points):
            point["dominated_costTokens"] = cost_dom.get(index)
            point["dominated_exactCostTokens"] = cost_exact_dom.get(index)
        frontier_time = _frontier(points, time_ok, "elapsedSeconds")
        frontier_cost = _frontier(points, cost_measured, "costTokens")
        frontier_exact = _frontier(points, cost_exact, "exactCostTokens")
        summary = document.get("summary") if isinstance(
            document.get("summary"), dict) else {}
        series_out.append({
            "series": item.get("series"), "arm": document.get("arm"),
            "stage": item.get("stage"),
            "reportKind": document.get("kind"),
            "planSha256": document.get("planSha256"),
            "generatedAt": document.get("generatedAt"),
            "finalPassRate": summary.get("finalPassRate"),
            "points": len(points),
            "scoredPoints": len(scored),
            "costKnownPoints": len(cost_measured),
            "exactCostPoints": len(cost_exact),
            "unknownCoveragePoints": sum(
                1 for point in points if point.get("coverage") == "unknown"),
            "elapsedOrigin": origin.isoformat() if origin else None,
            "elapsedOriginBasis": "series_min_observedAt",
            "pointsDetail": points,
            "frontier": {
                "time": frontier_time,
                "costMeasured": frontier_cost,
                "costExact": frontier_exact,
                "costCoveragePolicy": "exact_and_partial_measured_"
                                      "unknown_excluded_partial_visible",
            },
        })
    return {"series": series_out}


def aggregate_metrics(*, trial_id, stage=None, window=None, generations=None,
                      integrator_records=None, integrator_malformed=0,
                      board=None, proxy_records=None, proxy_malformed=0,
                      replay=None, inputs=None):
    gaps = []
    merge = _merge_section(integrator_records or [], integrator_malformed,
                           window)
    if not (integrator_records or []):
        gaps.append({"code": "integrator_journal_empty"})
    if merge["mergesPerHour"] is None and (integrator_records or []):
        gaps.append({"code": "merge_window_degenerate_or_empty"})
    gen = _generations_section(generations)
    proxy = _proxy_section(proxy_records or [], proxy_malformed)
    board_section = _board_section(board)
    gaps.extend(board_section.pop("gaps"))
    proxy_summary = proxy["summary"]
    if proxy_summary["conflictingUsageIds"]:
        gaps.append({"code": "proxy_usage_conflict",
                     "count": proxy_summary["conflictingUsageIds"]})
    if proxy_summary["missingUsageId"]:
        gaps.append({"code": "proxy_usage_id_missing",
                     "count": proxy_summary["missingUsageId"]})
    gen_combined = gen["combined"]
    proxy_combined = proxy_summary
    selected = ("proxyMetering" if proxy_summary["usageRecords"]
                else "generations" if gen_combined["generations"]
                else "none")
    selected_summary = (proxy_combined if selected == "proxyMetering"
                        else gen_combined if selected == "generations"
                        else {"tokens": None, "coverage": "unknown",
                              "generations": 0, "withTokens": 0})
    token_cost = {
        "selected": selected,
        "rule": "proxy_metering_authoritative_when_present_"
                "generations_and_proxy_never_summed",
        "combined": selected_summary,
        "generations": gen_combined,
        "proxyMetering": {k: proxy_combined[k] for k in (
            "records", "usageRecords", "duplicateUsageIds",
            "conflictingUsageIds", "missingUsageId", "malformedLines",
            "generations", "captured", "withTokens", "tokens", "coverage",
            "coverageCounts", "unknownWithTokens", "uncaptured")},
        "integratorCumulativeUsageSnapshotIsCheckpointNotAdditive": True,
    }
    replay_section = _replay_series(replay)
    report = {
        "schemaVersion": SCHEMA_VERSION, "kind": REPORT_KIND,
        "trialId": trial_id, "stage": stage,
        "window": merge["window"],
        "inputs": inputs or [],
        "mergeTrain": merge,
        "generations": gen,
        "board": board_section,
        "tokenCost": token_cost,
        "replay": replay_section,
        "gaps": gaps,
    }
    return report


def _resolve(base, value, *, field):
    if not isinstance(value, str) or not value.strip():
        _invalid(field, "path_required")
    path = Path(value.strip())
    return path if path.is_absolute() else base / path


def load_metrics_input(path):
    """Load `peer_multi_host_metrics_input` v1 and every referenced producer."""
    input_path = Path(path)
    document = _read_json(input_path, field="input")
    if not isinstance(document, dict):
        _invalid("input", "object_required")
    if document.get("schemaVersion") != SCHEMA_VERSION \
            or document.get("kind") != INPUT_KIND:
        _invalid("input", "unsupported_input")
    trial_id = document.get("trialId")
    if not isinstance(trial_id, str) or not trial_id.strip():
        _invalid("trialId", "string_required")
    base = input_path.resolve().parent
    inputs = [{"kind": "metrics_input", "path": str(input_path.resolve()),
               "sha256": _sha256_file(input_path)}]

    generations = []
    seen_nodes = set()
    seen_generation_files = set()
    for item in (document.get("generationsFiles") or []):
        if not isinstance(item, dict):
            _invalid("generationsFiles", "object_required")
        node_id = item.get("nodeId")
        if not isinstance(node_id, str) or not node_id.strip():
            _invalid("generationsFiles.nodeId", "string_required")
        node_id = node_id.strip()
        if node_id in seen_nodes:
            _invalid("generationsFiles.nodeId", "duplicate_node", nodeId=node_id)
        seen_nodes.add(node_id)
        file_path = _resolve(base, item.get("path"), field="generationsFiles.path")
        resolved_path = str(file_path.resolve()) if file_path.exists() \
            else str(file_path)
        if resolved_path in seen_generation_files:
            _invalid("generationsFiles.path", "duplicate_generations_file",
                     nodeId=node_id)
        seen_generation_files.add(resolved_path)
        doc = _read_json(file_path, field="generationsFile")
        if not isinstance(doc, dict) \
                or doc.get("kind") != "peer_trial_generations" \
                or doc.get("schemaVersion") != 1:
            _invalid("generationsFile", "unsupported_generations",
                     path=str(file_path))
        if doc.get("trialId") != trial_id.strip():
            _invalid("generationsFile", "mixed_trial", nodeId=node_id,
                     expected=trial_id.strip(), actual=doc.get("trialId"))
        generations.append({"nodeId": node_id, "document": doc})
        inputs.append({"kind": "generations", "nodeId": node_id,
                       "path": str(file_path), "sha256": _sha256_file(file_path)})

    integrator_records, integrator_malformed = [], 0
    if document.get("integratorJsonl"):
        file_path = _resolve(base, document["integratorJsonl"], field="integratorJsonl")
        integrator_records, integrator_malformed = _read_jsonl(
            file_path, field="integratorJsonl")
        inputs.append({"kind": "integrator_jsonl", "path": str(file_path),
                       "sha256": _sha256_file(file_path)})

    board = document.get("board") or {}
    if not isinstance(board, dict):
        _invalid("board", "object_required")
    board_section = {}
    if board.get("postsFile"):
        file_path = _resolve(base, board["postsFile"], field="board.postsFile")
        board_section["posts"] = _read_json(file_path, field="boardPosts")
        inputs.append({"kind": "board_posts", "path": str(file_path),
                       "sha256": _sha256_file(file_path)})
    elif board.get("posts") is not None:
        board_section["posts"] = board["posts"]
        inputs.append({"kind": "board_posts_inline",
                       "sha256": _sha256_bytes(canonical(board["posts"]))})
    for key in ("snapshotRequests", "auditRows"):
        file_key = key + "File"
        if board.get(file_key):
            file_path = _resolve(base, board[file_key], field="board." + file_key)
            board_section[key] = _read_json(file_path, field=key)
            inputs.append({"kind": "board_" + key, "path": str(file_path),
                           "sha256": _sha256_file(file_path)})
        elif board.get(key) is not None:
            board_section[key] = board[key]
            inputs.append({"kind": "board_" + key + "_inline",
                           "sha256": _sha256_bytes(canonical(board[key]))})

    proxy_records, proxy_malformed = [], 0
    if document.get("proxyMeteringJsonl"):
        file_path = _resolve(base, document["proxyMeteringJsonl"], field="proxyMeteringJsonl")
        proxy_records, proxy_malformed = _read_jsonl(
            file_path, field="proxyMeteringJsonl")
        inputs.append({"kind": "proxy_metering", "path": str(file_path),
                       "sha256": _sha256_file(file_path)})

    replay = []
    journal_cache = {}
    for item in (document.get("replayReports") or []):
        if not isinstance(item, dict):
            _invalid("replayReports", "object_required")
        file_path = _resolve(base, item.get("path"), field="replayReports.path")
        report = _read_json(file_path, field="replayReport")
        if not isinstance(report, dict) \
                or report.get("kind") != "peer-bench-replay" \
                or report.get("schemaVersion") != 1 \
                or report.get("arm") not in REPLAY_ARMS \
                or not isinstance(report.get("points"), list):
            _invalid("replayReport", "unsupported_replay_report",
                     path=str(file_path))
        series = item.get("series") or item.get("arm") or file_path.stem
        journal_records = journal_malformed = None
        journal_path = None
        journal_identity = None
        journal_supplied = False
        if item.get("integratorJsonl") is not None:
            journal_file = _resolve(base, item["integratorJsonl"],
                                    field="replayReports.integratorJsonl")
            cache_key = str(journal_file)
            if cache_key not in journal_cache:
                journal_cache[cache_key] = _read_jsonl(
                    journal_file, field="replayReports.integratorJsonl")
                inputs.append({"kind": "replay_integrator_jsonl",
                               "path": str(journal_file),
                               "sha256": _sha256_file(journal_file)})
            journal_records, journal_malformed = journal_cache[cache_key]
            journal_path = str(journal_file)
            journal_stat = os.stat(journal_file)
            journal_identity = (journal_stat.st_dev, journal_stat.st_ino)
            journal_supplied = True
        replay.append({"series": series, "stage": item.get("stage"),
                       "document": report,
                       "journalRecords": journal_records,
                       "journalMalformed": journal_malformed,
                       "journalPath": journal_path,
                       "journalIdentity": journal_identity,
                       "journalSupplied": journal_supplied})
        inputs.append({"kind": "replay_report", "series": series,
                       "path": str(file_path), "sha256": _sha256_file(file_path)})

    window = document.get("window")
    if window is not None and not isinstance(window, dict):
        _invalid("window", "object_required")
    return {"document": document, "trialId": trial_id.strip(),
            "stage": document.get("stage"), "window": window,
            "generations": generations, "integratorRecords": integrator_records,
            "integratorMalformed": integrator_malformed,
            "integratorSupplied": bool(document.get("integratorJsonl")),
            "board": board_section,
            "proxyRecords": proxy_records, "proxyMalformed": proxy_malformed,
            "replay": replay, "inputs": inputs}


def _journal_checkpoints(records):
    """merge_ok checkpoints exactly as peer_bench.replay would consume them."""
    checkpoints = []
    for record in records or []:
        if not isinstance(record, dict):
            continue
        kind = record.get("type", record.get("event"))
        if kind != "merge_ok":
            continue
        observed = record.get("observedAt")
        try:
            timestamp(str(observed))
        except (ValueError, TypeError):
            continue
        sha = record.get("newMainSha")
        if not isinstance(sha, str) or not _SHA_RE.match(sha):
            continue
        usage = _normalize_usage(record.get("cumulativeUsageSnapshot"))
        checkpoints.append({"observedAt": observed, "newMainSha": sha,
                            "tokens": usage["tokens"],
                            "coverage": usage["coverage"]})
    return checkpoints


def _checkpoint_key(sha, observed_at, tokens, coverage):
    return json.dumps([sha, observed_at, tokens, coverage],
                      separators=(",", ":"))


def _bind_checkpoints(records, document, series):
    """Bind one replay series to its supplied journal, empty included."""
    checkpoints = _journal_checkpoints(records)
    expected = sorted(_checkpoint_key(c["newMainSha"], c["observedAt"],
                                      c["tokens"], c["coverage"])
                      for c in checkpoints)
    actual = []
    for point in ((document or {}).get("points") or []):
        if not isinstance(point, dict) or point.get("baseline") is True:
            continue
        tokens = _token_int(point.get("tokens"))
        coverage = coverage_or_unknown(point.get("coverage"))
        actual.append(_checkpoint_key(point.get("newMainSha"),
                                      point.get("observedAt"),
                                      tokens, coverage))
    actual.sort()
    if actual != expected:
        _invalid("replayReports", "replay_journal_mismatch",
                 series=series, journalCheckpoints=len(expected),
                 replayPoints=len(actual))


def _non_baseline_points(document):
    return [point for point in ((document or {}).get("points") or [])
            if isinstance(point, dict) and point.get("baseline") is not True]


def _bind_replay_reports(loaded):
    """Bind every replay series to its own frozen journal; refuse sharing."""
    replay = loaded["replay"]
    if len(replay) > 1:
        identities = []
        for item in replay:
            if not item.get("journalSupplied"):
                _invalid("replayReports", "replay_journal_missing",
                         series=item.get("series"))
            identities.append(item.get("journalIdentity"))
        if len(set(identities)) != len(identities):
            _invalid("replayReports", "replay_journals_shared",
                     journals=sorted(item.get("journalPath") or ""
                                     for item in replay))
        for item in replay:
            _bind_checkpoints(item["journalRecords"],
                              item.get("document"), item.get("series"))
        return
    item = replay[0]
    if item.get("journalSupplied"):
        _bind_checkpoints(item["journalRecords"],
                          item.get("document"), item.get("series"))
    elif loaded.get("integratorSupplied"):
        _bind_checkpoints(loaded["integratorRecords"],
                          item.get("document"), item.get("series"))
    elif _non_baseline_points(item.get("document")):
        _invalid("replayReports", "replay_journal_missing",
                 series=item.get("series"))


def report_from_input(path, *, config_sha256=None, expected_trial_id=None,
                      expected_stage=None):
    loaded = load_metrics_input(path)
    document = loaded["document"]
    if expected_trial_id is not None \
            and loaded["trialId"] != str(expected_trial_id).strip():
        _invalid("trialId", "config_trial_mismatch",
                 expected=str(expected_trial_id).strip(),
                 actual=loaded["trialId"])
    input_stage = document.get("stage")
    if expected_stage is not None and input_stage is not None \
            and input_stage != expected_stage:
        _invalid("stage", "config_stage_mismatch", expected=expected_stage,
                 actual=input_stage)
    stage = expected_stage if expected_stage is not None else input_stage
    if loaded["replay"]:
        _bind_replay_reports(loaded)
    inputs = list(loaded["inputs"])
    if config_sha256:
        inputs.append({"kind": "stress_config", "sha256": config_sha256})
    return aggregate_metrics(
        trial_id=loaded["trialId"], stage=stage,
        window=loaded["window"], generations=loaded["generations"],
        integrator_records=loaded["integratorRecords"],
        integrator_malformed=loaded["integratorMalformed"],
        board=loaded["board"], proxy_records=loaded["proxyRecords"],
        proxy_malformed=loaded["proxyMalformed"], replay=loaded["replay"],
        inputs=inputs)


def _iter_files(root):
    root = Path(root)
    for path in sorted(root.rglob("*")):
        if path.is_file() and not path.is_symlink():
            yield path


def write_manifest(out_dir):
    out_dir = Path(out_dir)
    entries = []
    for path in _iter_files(out_dir):
        if path.name == MANIFEST_NAME:
            continue
        entries.append({"path": path.relative_to(out_dir).as_posix(),
                        "sha256": _sha256_file(path),
                        "bytes": path.stat().st_size})
    manifest = {"schemaVersion": SCHEMA_VERSION, "kind": EVIDENCE_KIND,
                "files": entries}
    write_new(out_dir / MANIFEST_NAME, manifest)
    return manifest


def verify_report_archive(out_dir):
    out_dir = Path(out_dir)
    manifest = _read_json(out_dir / MANIFEST_NAME, field="manifest")
    if not isinstance(manifest, dict) \
            or manifest.get("schemaVersion") != SCHEMA_VERSION \
            or manifest.get("kind") != EVIDENCE_KIND:
        raise Refusal("peer_multi_host_report_manifest_invalid",
                      field="manifest")
    files = manifest.get("files")
    if not isinstance(files, list):
        raise Refusal("peer_multi_host_report_manifest_invalid",
                      field="files")
    checked, mismatches, missing = 0, [], []
    listed = set()
    report_entry = False
    for entry in files:
        if not isinstance(entry, dict):
            mismatches.append({"path": None, "reason": "entry_not_object"})
            continue
        rel = entry.get("path")
        listed.add(rel)
        if rel == REPORT_NAME:
            report_entry = True
        target = (out_dir / str(rel)).resolve()
        if out_dir.resolve() not in target.parents:
            mismatches.append({"path": rel, "reason": "path_escapes_root"})
            continue
        if not target.is_file():
            missing.append(rel)
            continue
        checked += 1
        if _sha256_file(target) != entry.get("sha256"):
            mismatches.append({"path": rel})
    if not report_entry:
        mismatches.append({"path": REPORT_NAME,
                           "reason": "report_entry_missing"})
    else:
        try:
            report = _read_json(out_dir / REPORT_NAME, field="report")
        except Refusal:
            mismatches.append({"path": REPORT_NAME,
                               "reason": "report_unreadable"})
        else:
            if not isinstance(report, dict) \
                    or report.get("kind") != REPORT_KIND \
                    or report.get("schemaVersion") != SCHEMA_VERSION:
                mismatches.append({"path": REPORT_NAME,
                                   "reason": "report_kind_invalid"})
    unlisted = sorted(p.relative_to(out_dir).as_posix() for p in _iter_files(out_dir)
                      if p.relative_to(out_dir).as_posix() != MANIFEST_NAME
                      and p.relative_to(out_dir).as_posix() not in listed)
    return {"ok": not mismatches and not missing and not unlisted,
            "checked": checked, "missing": missing,
            "mismatches": mismatches, "unlisted": unlisted}


def write_report_bundle(out_dir, report):
    out_dir = Path(out_dir)
    if out_dir.exists():
        refuse("peer_multi_host_report_output_exists", path=str(out_dir))
    out_dir.mkdir(parents=True)
    write_new(out_dir / REPORT_NAME, report)
    write_manifest(out_dir)
    result = verify_report_archive(out_dir)
    if not result["ok"]:
        refuse("peer_multi_host_report_verify_failed", result=result)
    return {"report": str(out_dir / REPORT_NAME),
            "manifest": str(out_dir / MANIFEST_NAME), **result}


def _parser():
    parser = argparse.ArgumentParser(prog="peer_bench.multi_host_metrics")
    parser.add_argument("--input", required=True)
    parser.add_argument("--config", default=None)
    parser.add_argument("--out", required=True)
    return parser


def main(argv=None):
    args = _parser().parse_args(argv)
    try:
        config_sha = None
        expected_trial_id = expected_stage = None
        if args.config:
            from . import multi_host
            config = multi_host.load_config(args.config)
            config_sha = _sha256_file(args.config)
            expected_trial_id = config["trialId"]
            expected_stage = config["stage"]
        report = report_from_input(args.input, config_sha256=config_sha,
                                   expected_trial_id=expected_trial_id,
                                   expected_stage=expected_stage)
        result = write_report_bundle(args.out, report)
        print(json.dumps({"ok": True, **result}, sort_keys=True))
        return 0
    except Refusal as refusal:
        print(json.dumps(refusal.as_dict(), sort_keys=True))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
