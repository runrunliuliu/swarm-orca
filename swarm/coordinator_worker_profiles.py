"""Resolve model-only Worker selection from reviewed, pinned local policy.

This is Swarm policy, not the Coordinator profile or a native capability probe.
The trusted Operator may select a policy file via SWARM_WORKER_PROFILES.
Requests still cannot select paths, override settings or request fallbacks.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets

from coordinator_io import FilePinChanged, digest, parse, pinned, read_bytes, require


PROFILES = Path(__file__).resolve().with_name("worker-model-profiles.json")

# Closed set. A new agent is supported only when its fixed launch shape is reviewed here;
# this is not a free-form agent field.
AGENTS = ("trae", "pi", "codex-ark", "codebuddy")

# Agents that own the model outside the Orca CLI. Orca has no launch-preference catalog
# for them, so --model/--effort/--backend-variant are refused before a terminal exists.
# The profile therefore declares the model identity and pins only the agent; the plan
# must not invent a model flag, and the Operator must verify the agent config separately.
AGENT_CONFIG_MODELS = frozenset({"codex-ark"})

# Launch transport each reviewed agent's vendor path actually honors. This is a closed table and
# not a request field: the transport belongs to the agent, so a caller cannot ask for a shape the
# vendor refuses. Measured 2026-11-09 on codex-ark 0.163.0: the wrapper always injects
# `--remote <socket>`, and that CLI accepts `--remote` only for the TUI, so `codex-ark exec ...`
# fails with "only supported for interactive TUI commands" before any turn starts. Trae keeps both
# because its exec plan is a separately reviewed contract (trae-exec-stream-v1), not a fallback.
AGENT_TRANSPORT = {"trae": "both", "pi": "tui-only", "codex-ark": "tui-only",
                   "codebuddy": "tui-only"}

# An agent outside this table is not a reviewed Swarm launch shape; this table then abstains
# instead of claiming to describe every agent the Orca runtime can start.
TRANSPORTS = ("tui", "exec")


def transport(agent, want="tui"):
    """Return an agent's declared transport, refusing a shape its vendor path cannot honor."""
    require(want in TRANSPORTS, "unknown_launch_transport:" + str(want))
    supported = AGENT_TRANSPORT.get(agent)
    if supported is not None:
        require(supported in ("both", want + "-only"),
                "agent_transport_unsupported:" + str(agent) + ":" + str(want) + ":" + supported)
    return supported


def source():
    """Return the policy path the caller must pin; an override never falls back."""
    return os.environ.get("SWARM_WORKER_PROFILES", str(PROFILES))


def reviewed(source_path, sha256):
    """Read the active policy without conflating a wrong pin source with a change."""
    try:
        return pinned({"path": source_path, "sha256": sha256})
    except OSError:
        # Missing, unreadable or non-canonical override: an explicit, path-free refusal.
        require(False, "worker_profiles_unreadable")
    except FilePinChanged:
        require(not pins_bundled_fixture(source_path, sha256),
                "worker_profiles_pin_source_mismatch")
        raise


def pins_bundled_fixture(source_path, sha256):
    """Only a pin taken from the bundled file while an override is active can do this."""
    if source_path == str(PROFILES):
        return False
    try:
        return sha256 == digest(read_bytes(PROFILES))
    except OSError:
        return False


def _load_profiles(sha256):
    # Preserve the supplied path for pinned()'s canonical/non-symlink checks.
    # An explicit invalid override must never fall back to the bundled fixture.
    active = source()
    require(bool(active), "empty_worker_profiles_path")
    ref = {"path": active, "sha256": sha256}
    config = parse(reviewed(active, sha256))
    require(isinstance(config, dict) and set(config) == {"schema_version", "scope", "profiles"}
            and type(config["schema_version"]) is int and config["schema_version"] == 1
            and config["scope"] == "swarm_worker_only"
            and isinstance(config["profiles"], dict) and config["profiles"],
            "invalid_worker_profiles")
    for name, profile in config["profiles"].items():
        require(isinstance(name, str) and name.strip() and "\0" not in name
                and isinstance(profile, dict)
                and set(profile) == {"agent", "effort", "backend_variant", "blocked_reason"},
                "invalid_worker_profile")
        require(profile["agent"] in AGENTS
                and (profile["blocked_reason"] is None
                     or isinstance(profile["blocked_reason"], str) and profile["blocked_reason"].strip()),
                "invalid_worker_profile_settings")
        if profile["agent"] == "trae":
            require(profile["effort"] in (None, "high", "xhigh")
                    and profile["backend_variant"] in ("max", "standard"),
                    "invalid_worker_profile_settings")
        elif profile["agent"] == "pi":
            # A Pi profile is one provider-qualified --model selector. Trae effort and Max
            # are not Pi thinking levels, so carrying either here is rejected, not converted.
            require(profile["effort"] is None and profile["backend_variant"] is None,
                    "invalid_pi_profile_settings")
        elif profile["agent"] == "codebuddy":
            # CodeBuddy takes one opaque model id, not a Pi provider selector, and its reviewed
            # launch shape has no effort or backend variant; carrying either is refused.
            require(profile["effort"] is None and profile["backend_variant"] is None,
                    "invalid_codebuddy_profile_settings")
        else:
            # Codex Ark keeps its model, catalog, authentication and effort in the wrapper
            # config, so no launch override is expressible. The key is scoped to the agent to
            # keep a declared model identity from being reused as another agent's model id.
            require(name.startswith("codex-ark/") and bool(name[len("codex-ark/"):].strip()),
                    "invalid_codex_ark_profile_key")
            require(profile["effort"] is None and profile["backend_variant"] is None,
                    "invalid_codex_ark_profile_settings")
    return ref, config["profiles"]


def _eligible(profile):
    if profile["blocked_reason"] is not None:
        return False
    if profile["agent"] == "trae" and profile["backend_variant"] != "max":
        return False
    supported = AGENT_TRANSPORT.get(profile["agent"])
    return supported is None or supported in ("both", "tui-only")


def _build_resolved(ref, model, profile):
    agent_config_model = profile["agent"] in AGENT_CONFIG_MODELS
    settings = {"agent": profile["agent"]}
    if not agent_config_model:
        settings["model"] = model
    for key in ("effort", "backend_variant"):
        if profile[key] is not None:
            settings[key] = profile[key]
    # model_source records that this model is declared, not enforced by the plan's argv.
    # The worker path only exists as a runtime-managed TUI launch, so a profile whose agent has
    # no TUI shape fails here, before a terminal or a plan exists.
    return settings, {"config": ref, "model": model,
                      "model_source": "agent_config" if agent_config_model else "worker_argv",
                      "launch_transport": transport(profile["agent"]), **profile}


def resolve(model, sha256):
    ref, profiles = _load_profiles(sha256)
    require(model in profiles, "worker_model_not_in_fixed_profiles")
    profile = profiles[model]
    require(profile["blocked_reason"] is None,
            "worker_profile_blocked:" + model + ":" + str(profile["blocked_reason"]))
    if profile["agent"] == "trae":
        # Standard was reviewed only for GPT-5.4, retired from the Trae catalog on 2026-11-28.
        # Max is therefore the only accepted Trae backend: a profile declaring Standard now
        # fails this gate instead of being silently converted, dropped or left as Max.
        require(profile["backend_variant"] == "max", "worker_backend_adapter_unverified")
    return _build_resolved(ref, model, profile)


def pick(sha256, *, seed=None, exclude=()):
    """Select one eligible model from the pinned profiles without mutating state.

    Omit seed for uniform OS randomness; pass seed (for example "<run_id>:<task_id>") for
    deterministic selection across replays. Use exclude to diversify a multi-worker wave or
    choose a different agent for independent review.
    """
    if seed is not None:
        require(isinstance(seed, str) and bool(seed.strip()) and "\0" not in seed,
                "invalid_worker_pick_seed")
    # A bare string would otherwise iterate character by character and silently exclude nothing.
    require(not isinstance(exclude, (str, bytes)), "invalid_worker_pick_exclude")
    excluded = set()
    for item in exclude:
        require(isinstance(item, str) and bool(item.strip()) and "\0" not in item,
                "invalid_worker_pick_exclude")
        excluded.add(item)
    ref, profiles = _load_profiles(sha256)
    # An unknown name would be echoed as an exclusion that never applied, so reject it.
    require(not excluded.difference(profiles), "invalid_worker_pick_exclude")
    eligible_models = sorted(name for name, profile in profiles.items() if _eligible(profile))
    candidates = [name for name in eligible_models if name not in excluded]
    require(bool(candidates), "no_eligible_worker_profiles")
    if seed is None:
        chosen = secrets.choice(candidates)
    else:
        index = int.from_bytes(hashlib.sha256(seed.encode("utf-8")).digest(), "big") % len(candidates)
        chosen = candidates[index]
    _, resolved_profile = _build_resolved(ref, chosen, profiles[chosen])
    return {
        "schema_version": 1,
        "mode": "native_worker_model_pick",
        "model": chosen,
        "selection_mode": "random" if seed is None else "seeded",
        "seed": seed,
        "eligible_models": eligible_models,
        "excluded_models": sorted(excluded),
        "resolved_profile": resolved_profile,
        "effectsApplied": False,
        "runtime_verified": False,
    }


def pick_cli_main(argv):
    parser = argparse.ArgumentParser(
        description="Pick one eligible Worker model from the pinned profile policy")
    parser.add_argument("--profiles-sha256", required=True)
    parser.add_argument("--seed")
    parser.add_argument("--exclude", action="append", default=[])
    args = parser.parse_args(argv)
    try:
        picked = pick(args.profiles_sha256, seed=args.seed, exclude=args.exclude)
    except (OSError, ValueError) as error:
        print(json.dumps({"ok": False, "effectsApplied": False,
                          "error": "worker_profiles_unreadable" if isinstance(error, OSError) else str(error)}))
        return 2
    print(json.dumps(picked, ensure_ascii=False, indent=2))
    return 0
