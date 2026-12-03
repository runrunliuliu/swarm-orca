"""Versioned evaluator configuration: explicit values, no hidden defaults.

The schema is closed on purpose. A private deployment adds paths and harness argv through
`adapterConfig`, whose shape belongs to the selected adapter — the core never learns a benchmark
field. Everything the core *does* enforce (queue bound, per-member bound, resource limits,
isolation tier, cutoff policy) is named here so a config hash describes the whole protocol.

`tier2-enforced` is refused rather than accepted-and-ignored: this package ships no enforced
executor, and a config value is not evidence that one exists. Tier 1 is cooperative same-UID
isolation — see `peer_swarm.runner.isolation_declaration`.
"""

from coordinator_io import canonical, digest

from .errors import refuse

CONFIG_SCHEMA_VERSION = 1
DIRECTIONS = ("minimize", "maximize")
# Frozen tie-break order: earliest eligible acceptance, then candidate content hash. Changing it
# changes what "best" means, so it is part of the declared rule, not a tunable.
TIE_BREAK = ("earliestAccepted", "candidateSha256")
SUPPORTED_ISOLATION_TIERS = ("tier1-cooperative",)
REFUSED_ISOLATION_TIERS = ("tier2-enforced",)

_SECTIONS = ("schemaVersion", "adapter", "score", "queue", "limits", "cpuAffinity",
             "isolation", "cutoff", "adapterConfig")


def _integer(value, code, *, low, high):
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        refuse(code, value=repr(value), low=low, high=high)
    return value


def _section(value, keys):
    if not isinstance(value, dict):
        refuse("evaluator_config_invalid", section=keys[0])
    unknown = sorted(set(value) - set(keys))
    if unknown:
        refuse("evaluator_config_unknown_field", fields=unknown)
    missing = sorted(set(keys) - set(value))
    if missing:
        refuse("evaluator_config_missing_field", fields=missing)
    return value


def validate(value):
    """Return a normalized copy of `value`, or raise `Refusal` with a documented code."""
    if not isinstance(value, dict):
        refuse("evaluator_config_invalid", reason="object_required")
    unknown = sorted(set(value) - set(_SECTIONS))
    if unknown:
        refuse("evaluator_config_unknown_field", fields=unknown)
    missing = sorted(set(_SECTIONS) - set(value))
    if missing:
        refuse("evaluator_config_missing_field", fields=missing)
    if value["schemaVersion"] != CONFIG_SCHEMA_VERSION:
        refuse("evaluator_schema_unsupported", schemaVersion=value["schemaVersion"],
               supported=CONFIG_SCHEMA_VERSION)

    adapter = _section(value["adapter"], ("name", "version"))
    if not isinstance(adapter["name"], str) or not adapter["name"].strip():
        refuse("evaluator_config_invalid", field="adapter.name")
    adapter = {"name": adapter["name"].strip(),
               "version": _integer(adapter["version"], "evaluator_config_invalid",
                                   low=1, high=1_000_000)}

    score = _section(value["score"], ("direction", "tieBreak"))
    if score["direction"] not in DIRECTIONS:
        refuse("evaluator_config_invalid", field="score.direction",
               values=list(DIRECTIONS))
    if tuple(score["tieBreak"]) != TIE_BREAK:
        refuse("evaluator_config_invalid", field="score.tieBreak",
               expected=list(TIE_BREAK))

    queue = _section(value["queue"], ("maxOutstandingPerMember", "maxQueueDepth"))
    queue = {
        "maxOutstandingPerMember": _integer(
            queue["maxOutstandingPerMember"], "evaluator_config_invalid", low=1, high=64),
        "maxQueueDepth": _integer(queue["maxQueueDepth"], "evaluator_config_invalid",
                                  low=1, high=4096),
    }

    limits = _section(value["limits"], ("wallSeconds", "cpuSeconds", "memoryBytes",
                                        "outputBytes", "threads"))
    limits = {
        "wallSeconds": _integer(limits["wallSeconds"], "evaluator_config_invalid",
                                low=1, high=86_400),
        "cpuSeconds": _integer(limits["cpuSeconds"], "evaluator_config_invalid",
                               low=1, high=86_400),
        "memoryBytes": _integer(limits["memoryBytes"], "evaluator_config_invalid",
                                low=64 * 1024 * 1024, high=64 * 1024 * 1024 * 1024),
        "outputBytes": _integer(limits["outputBytes"], "evaluator_config_invalid",
                                low=1024, high=1024 * 1024),
        "threads": _integer(limits["threads"], "evaluator_config_invalid", low=1, high=64),
    }
    if limits["cpuSeconds"] > limits["wallSeconds"] + 1:
        refuse("evaluator_config_invalid", field="limits.cpuSeconds",
               reason="cpuSeconds_exceeds_wallSeconds")

    affinity = value["cpuAffinity"]
    if affinity is not None:
        if (not isinstance(affinity, list) or not affinity
                or any(isinstance(cpu, bool) or not isinstance(cpu, int) or cpu < 0
                       or cpu > 4095 for cpu in affinity)
                or len(set(affinity)) != len(affinity)):
            refuse("evaluator_config_invalid", field="cpuAffinity")
        affinity = sorted(affinity)

    isolation = _section(value["isolation"], ("tier",))
    if isolation["tier"] in REFUSED_ISOLATION_TIERS:
        refuse("evaluator_isolation_tier_unsupported", tier=isolation["tier"],
               reason="no_enforced_executor_shipped")
    if isolation["tier"] not in SUPPORTED_ISOLATION_TIERS:
        refuse("evaluator_config_invalid", field="isolation.tier",
               values=list(SUPPORTED_ISOLATION_TIERS))

    cutoff = _section(value["cutoff"], ("drainSeconds", "lateResultsArchived"))
    if cutoff["lateResultsArchived"] is not True:
        refuse("evaluator_config_invalid", field="cutoff.lateResultsArchived",
               reason="late_results_must_be_archived_but_ineligible")
    cutoff = {
        "drainSeconds": _integer(cutoff["drainSeconds"], "evaluator_config_invalid",
                                 low=0, high=3600),
        "lateResultsArchived": True,
    }

    if not isinstance(value["adapterConfig"], dict):
        refuse("evaluator_config_invalid", field="adapterConfig")

    return {
        "schemaVersion": CONFIG_SCHEMA_VERSION,
        "adapter": adapter,
        "score": {"direction": score["direction"], "tieBreak": list(TIE_BREAK)},
        "queue": queue,
        "limits": limits,
        "cpuAffinity": affinity,
        "isolation": {"tier": isolation["tier"]},
        "cutoff": cutoff,
        "adapterConfig": value["adapterConfig"],
    }


def config_hash(value):
    """sha256 of the normalized document; the same bytes a private plan can pin."""
    return digest(canonical(validate(value)))
