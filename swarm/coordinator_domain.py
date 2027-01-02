"""Fixed domain selection for the existing strict control chain; no plugins."""

from pathlib import Path

from coordinator_io import canonical, parse, pinned, path, scoped_json, validate_ref
from coordinator_tui_errors import require


FIELDS = ("requirements", "paths", "barriers", "decision", "next_action")
SOFTWARE = "software-development-v1"
COUNCIL = "council-v1"
ADAPTERS = ("rsi-authorized-progress-v1", "rsi-authorized-progress-v2", SOFTWARE)
BINDING_ADAPTERS = (SOFTWARE, COUNCIL)


def domain_module(adapter):
    """The one fixed checker module for a pinned domain-binding adapter."""
    if adapter == COUNCIL:
        import council
        return council
    import software_development
    return software_development


def validate_handoff(contract):
    """A software S0 handoff cannot lose its opt-in when building the session gate.

    Legacy handoffs remain opaque bytes. Only the new JSON domain_binding member
    opts into this contract; no interpretation or rewrite of historical prose.
    """
    raw = pinned(contract["handoff"])
    try:
        handoff = parse(raw)
    except ValueError:
        handoff = None
    selected = isinstance(handoff, dict) and "domain_binding" in handoff
    if selected or "domain_binding" in contract:
        require(selected and "domain_binding" in contract
                and canonical(handoff["domain_binding"]) == canonical(contract["domain_binding"]),
                "software_handoff_binding_changed")


def selection(config, contract):
    """The startup identity owns opt-in, not a mutable checkpoint or config."""
    config = config or {}
    explicit = "domain_binding" in contract or "domain_binding" in config
    if explicit:
        require("domain_binding" in contract and "domain_binding" in config
                and canonical(config["domain_binding"]) == canonical(contract["domain_binding"]),
                "tui_domain_binding_changed")
        require("authority_binding" not in config, "tui_domain_binding_conflict")
        require(isinstance(config["domain_binding"], dict)
                and config["domain_binding"].get("adapter") in BINDING_ADAPTERS,
                "tui_domain_adapter_unsupported")
        return config["domain_binding"]["adapter"]
    return ADAPTERS[1] if "authority_binding" in config else ADAPTERS[0]


def validate_startup_binding(binding, startup):
    """Startup-contract binding check dispatched by the pinned adapter."""
    adapter = binding.get("adapter") if isinstance(binding, dict) else None
    require(adapter in BINDING_ADAPTERS, "tui_domain_adapter_unsupported")
    return domain_module(adapter).validate_binding(binding, startup)


def validate_config_binding(config, contract):
    adapter = selection(config, contract)
    if adapter in BINDING_ADAPTERS:
        module = domain_module(adapter)
        domain = module.validate_binding(config["domain_binding"], contract)
        prefix = "council" if adapter == COUNCIL else "software"
        require(config["acceptance"] == domain["acceptance"], prefix + "_acceptance_changed")
        require(config["deadline"] == domain["policy"]["deadline"], prefix + "_deadline_changed")
        return domain


def checkpoint_projection(source, adapter):
    """The shared five-field checkpoint embedded in one domain source document."""
    if adapter == COUNCIL:
        return source.get("checkpoint_projection")
    if all(k in source for k in FIELDS):
        return {k: source[k] for k in FIELDS}
    return None


def validate_domain(record, contract, config=None, *, current=False):
    adapter = selection(config, contract)
    domain = record["domain_check"]
    if adapter not in BINDING_ADAPTERS:
        # Fixed historical implementation, including its exact receipt semantics.
        from coordinator_tui_checkpoint import validate_rsi_domain
        return validate_rsi_domain(record, contract, config)
    require(isinstance(domain, dict) and domain.get("adapter") == adapter,
            "tui_domain_adapter_unsupported")
    module = domain_module(adapter)
    task = validate_config_binding(config, contract)
    require(set(domain) == {"adapter", "source", "receipt"}, "tui_domain_check_required")
    roots = contract["observation"]["roots"]
    for key in ("source", "receipt"):
        validate_ref(domain[key])
        require(any(path(domain[key]["path"]).is_relative_to(Path(root)) for root in roots),
                "tui_domain_evidence_outside_roots")
    scope = task["scope"]
    source = scoped_json(domain["source"], scope["read_roots"], scope["exclude_paths"])
    receipt = scoped_json(domain["receipt"], scope["read_roots"], scope["exclude_paths"])
    expected = module.check(config["domain_binding"], contract, domain["source"], current=current)
    require(canonical(receipt) == canonical(expected),
            "council_receipt_mismatch" if adapter == COUNCIL else "software_receipt_mismatch")
    require(canonical(record["checkpoint"]) == canonical(checkpoint_projection(source, adapter)),
            "tui_domain_projection_mismatch")
    return domain
