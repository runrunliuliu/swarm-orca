"""Council-v1 read-only domain checker and offline replay.

Validates pinned council records (domain_binding, 议题契约, round snapshots,
proposals, reviews, redivergences, decision record) against the frozen wire
contract in docs/design/council-schema.md and emits one deterministic domain
receipt. The checker never judges creative merit, calls Git or Orca, executes
nothing and grants no authority; native identity, real isolation and semantic
adequacy stay external audit facts, which the receipt coverage string states.
"""

import argparse
import os
from pathlib import Path
import re
import stat

from coordinator_domain import FIELDS
from coordinator_io import (canonical, digest, file_ref, now, parse, path, pinned,
                            publish_new, scoped_json, scoped_refs, timestamp,
                            validate_ref)
from coordinator_loop import checkpoint_route
from coordinator_tui_errors import failure, require


ADAPTER = "council-v1"
LIMITS = ("council_scoped_record_consistency_only; native_identity_semantic_"
          "judgement_and_execution_require_external_audit")
MATERIALS = ("skill", "discussion", "coordinator_loop", "council_host")
MATERIAL_PATHS = {"skill": "SKILL.md", "discussion": "references/discussion.md",
                  "coordinator_loop": "references/coordinator-loop.md",
                  "council_host": "references/council.md"}
READ_ROLES = ("operator", "coordinator")
STAGES = ("blind_drafts", "aggregation", "cross_examination", "dual_review",
          "final_ballot", "decision_record")
DELIVERY_MODES = ("mailbox_only", "isolated_file", "shared_unisolated")
TERMINALS = ("decided", "insufficient-evidence", "escalate-value-choice",
             "stopped-budget")
DELIVERABLES = ("choice", "record")
OPERATIONS = ("read", "experiment", "record")
POLICY_SPECS = ("quick", "standard", "deep")
VERDICTS = ("approved", "changes_requested")
REVISION_AUTHOR_CAP = {"quick": 2, "standard": 2, "deep": None}

BINDING_FIELDS = {"schema_version", "adapter", "contract", "checker",
                  "materials", "reads"}
STARTUP_FIELDS = {"schema_version", "observation", "workspace", "operator",
                  "coordinator", "domain_binding"}
STARTUP_OPTIONAL = {"run", "runtime"}
CONTRACT_FIELDS = {"schema_version", "decision_id", "topic", "baseline",
                   "evidence_root", "acceptance", "criteria", "decider",
                   "deliverable", "experts", "repository", "scope", "policy"}
TOPIC_FIELDS = {"question", "default_plan", "known_evidence", "hypotheses",
                "hard_constraints", "out_of_scope"}
EXPERT_FIELDS = {"id", "intent", "independence"}
INDEPENDENCE_FIELDS = {"author_isolation", "draft_visibility",
                       "context_exposure", "model_diversity"}
REPOSITORY_FIELDS = {"root", "worktree", "branch", "base_commit"}
SCOPE_FIELDS = {"read_roots", "write_roots", "exclude_paths", "operations"}
POLICY_FIELDS = {"spec", "max_workers", "expert_net_token_budget",
                 "system_total_token_budget", "cost_budget", "deadline",
                 "max_active_redivergences"}
DECIDER_FIELDS = {"actor", "authority_ref"}
REQUIREMENT_FIELDS = {"id", "stage", "specs", "verification", "manual_method"}
SOURCE_FIELDS = {"schema_version", "adapter", "decision_id", "contract_sha256",
                 "observed_at", "terminal", "deliverable", "snapshots",
                 "proposals", "redivergences", "usage", "decision_record",
                 "open_points", "milestone_history", "signoff_validity",
                 "checkpoint_projection", "counts", "prior_source"}
COUNTS_FIELDS = {"round_trips", "active_redivergences"}
SNAPSHOT_FIELDS = {"schema_version", "snapshot_id", "seq", "prev", "stage",
                   "participants", "delivery_mode", "records", "next_action"}
PARTICIPANT_FIELDS = {"expert", "native_task", "dispatch", "terminal",
                      "session", "visible_inputs", "context_exposed"}
SNAPSHOT_RECORDS_FIELDS = {"blind_drafts", "public_snapshot", "proposals",
                           "open_points"}
NEXT_ACTION_FIELDS = {"reason", "participants", "expected_change"}
PROPOSAL_FIELDS = {"schema_version", "proposal_id", "version", "parent",
                   "snapshot", "source_ideas", "revision_authors", "claims",
                   "counterexamples", "changes", "reviews"}
SOURCE_IDEA_FIELDS = {"idea_id", "author", "snapshot_ref"}
CHANGES_FIELDS = {"scope", "benefits", "costs", "evidence"}
REVIEW_FIELDS = {"reviewer", "proposal_id", "version", "snapshot_sha256",
                 "verdict", "findings", "reviewed_at"}
REDIVERGENCE_FIELDS = {"schema_version", "id", "seq", "consumed",
                       "max_active_redivergences", "scope", "proposer",
                       "falsifiable_check", "invalidated_signoffs"}
DECISION_FIELDS = {"schema_version", "decision_id", "terminal", "selected",
                   "reasons", "owner", "reopen_conditions", "recorded_at"}
DRAFT_FIELDS = {"schema_version", "expert", "idea_id", "text"}
READ_FIELDS = {"actor", "materials", "source_records"}
USAGE_FIELDS = {"expert_net_tokens", "system_total_tokens", "unknown"}
SIGNOFF_FIELDS = {"proposal_id", "version", "reviewers", "valid_for_current",
                  "reason"}
MILESTONE_FIELDS = {"met_at_seq", "evidence"}


def shape(value, keys, code="council_schema_invalid"):
    require(isinstance(value, dict) and set(value) == set(keys), code)


def text(value):
    return isinstance(value, str) and bool(value.strip()) and "\0" not in value


def sha(value):
    return isinstance(value, str) and re.fullmatch(r"[a-f0-9]{64}", value) is not None


def location(value):
    """Canonical absolute path spelling; existence is checked separately."""
    require(text(value), "council_path_invalid")
    target = Path(value)
    require(target.is_absolute() and str(target) == value and ".." not in target.parts
            and target.resolve() == target and not target.is_symlink(),
            "council_path_invalid")
    return target


def inside(target, roots):
    return any(target.is_relative_to(Path(root)) for root in roots)


def references(refs, roots, excluded=(), *, nonempty=True):
    require(isinstance(refs, list) and (refs or not nonempty),
            "council_source_records_required")
    scoped_refs(refs, [Path(r) for r in roots], [Path(p) for p in excluded])
    require(len({r["path"] for r in refs}) == len(refs), "council_duplicate_reference")


def root_json(ref, root):
    """A pinned record that must live inside the authorized evidence root."""
    validate_ref(ref)
    require(inside(path(ref["path"]), [root]), "council_evidence_outside_root")
    record = parse(pinned(ref))
    require(isinstance(record, dict), "council_record_not_object")
    return record


def ref_key(ref):
    return canonical(ref)


def validate_context(context):
    """Minimal offline runtime context for P1 replay; P2 owns the real startup."""
    require(isinstance(context, dict) and STARTUP_FIELDS <= set(context)
            and set(context) <= STARTUP_FIELDS | STARTUP_OPTIONAL
            and type(context["schema_version"]) is int
            and context["schema_version"] == 1, "council_startup_invalid")
    observation = context["observation"]
    require(isinstance(observation, dict) and set(observation) == {"roots"}
            and isinstance(observation["roots"], list) and observation["roots"]
            and all(isinstance(r, str) for r in observation["roots"]),
            "council_startup_invalid")
    for root in observation["roots"]:
        location(root)
    workspace = context["workspace"]
    require(isinstance(workspace, dict) and set(workspace) == {"path"}
            and isinstance(workspace["path"], str), "council_startup_invalid")
    path(workspace["path"], directory=True)
    require(text(context["operator"]) and text(context["coordinator"])
            and isinstance(context["domain_binding"], dict),
            "council_startup_invalid")
    return context


def validate_binding(binding, startup):
    shape(binding, BINDING_FIELDS)
    require(type(binding["schema_version"]) is int and binding["schema_version"] == 1
            and binding["adapter"] == ADAPTER, "council_adapter_unsupported")
    require(binding["checker"] == file_ref(Path(__file__).resolve()),
            "council_checker_changed")
    roots = startup["observation"]["roots"]
    contract = scoped_json(binding["contract"], roots)
    validate_contract(contract, startup)
    evidence_root = path(contract["evidence_root"], directory=True)
    require(inside(path(binding["contract"]["path"]), [evidence_root]),
            "council_contract_outside_evidence_root")
    workspace = path(startup["workspace"]["path"], directory=True)
    base = workspace / "swarm/skills/swarm-orchestration"
    materials = binding["materials"]
    shape(materials, MATERIALS)
    for key in MATERIALS:
        expected = base / MATERIAL_PATHS[key]
        validate_ref(materials[key])
        require(materials[key]["path"] == str(expected),
                "council_role_material_changed")
        scoped_refs([materials[key]], [workspace],
                    [Path(p) for p in contract["scope"]["exclude_paths"]])
    shape(binding["reads"], set(READ_ROLES))
    material_pins = {canonical(materials[key]) for key in MATERIALS}
    for role in READ_ROLES:
        validate_ref(binding["reads"][role])
        require(inside(path(binding["reads"][role]["path"]), roots),
                "tui_domain_evidence_outside_roots")
        read = scoped_json(binding["reads"][role], contract["scope"]["read_roots"],
                           contract["scope"]["exclude_paths"])
        shape(read, READ_FIELDS)
        require(read["actor"] == startup[role], "council_role_read_mismatch")
        require(isinstance(read["materials"], list) and read["materials"]
                and len({canonical(m) for m in read["materials"]})
                == len(read["materials"])
                and all(canonical(m) in material_pins for m in read["materials"]),
                "council_role_read_mismatch")
        if role == "operator":
            require(canonical(materials["discussion"]) in
                    {canonical(m) for m in read["materials"]},
                    "council_role_read_mismatch")
        else:
            require({canonical(m) for m in read["materials"]} == material_pins,
                    "council_role_read_mismatch")
        references(read["source_records"], contract["scope"]["read_roots"],
                   contract["scope"]["exclude_paths"])
    return contract


def validate_contract(contract, startup):
    shape(contract, CONTRACT_FIELDS, "council_contract_invalid")
    require(type(contract["schema_version"]) is int
            and contract["schema_version"] == 1
            and text(contract["decision_id"]), "council_contract_invalid")
    topic = contract["topic"]
    shape(topic, TOPIC_FIELDS, "council_contract_invalid")
    require(text(topic["question"]) and text(topic["default_plan"]),
            "council_contract_invalid")
    for key in ("hypotheses", "hard_constraints", "out_of_scope"):
        require(isinstance(topic[key], list) and all(text(v) for v in topic[key]),
                "council_contract_invalid")
    scope = contract["scope"]
    shape(scope, SCOPE_FIELDS, "council_scope_invalid")
    for key in ("read_roots", "write_roots", "exclude_paths"):
        values = scope[key]
        require(isinstance(values, list)
                and (values or key == "exclude_paths")
                and all(text(v) for v in values)
                and len(set(values)) == len(values), "council_scope_invalid")
        for value in values:
            location(value)
    operations = scope["operations"]
    require(isinstance(operations, list) and operations
            and len(set(operations)) == len(operations)
            and set(operations) <= set(OPERATIONS), "council_operations_invalid")
    read_roots = scope["read_roots"]
    excluded = scope["exclude_paths"]
    evidence_root = path(contract["evidence_root"], directory=True)
    require(inside(evidence_root, read_roots)
            and inside(evidence_root, startup["observation"]["roots"])
            and not inside(evidence_root, excluded),
            "council_evidence_root_outside_scope")
    repository = contract["repository"]
    shape(repository, REPOSITORY_FIELDS, "council_repository_invalid")
    path(repository["root"], directory=True)
    worktree = path(repository["worktree"], directory=True)
    require(text(repository["branch"])
            and isinstance(repository["base_commit"], str)
            and re.fullmatch(r"[a-f0-9]{40}|[a-f0-9]{64}",
                             repository["base_commit"]),
            "council_repository_invalid")
    require(not evidence_root.is_relative_to(worktree)
            and not worktree.is_relative_to(evidence_root),
            "council_evidence_root_inside_repository")
    require(inside(worktree, read_roots), "council_repository_read_scope_required")
    for value in scope["write_roots"]:
        target = location(value)
        require(target == evidence_root or target.is_relative_to(evidence_root),
                "council_write_scope_invalid")
    require(contract["deliverable"] in DELIVERABLES, "council_deliverable_invalid")
    decider = contract["decider"]
    shape(decider, DECIDER_FIELDS, "council_decider_invalid")
    require(text(decider["actor"]), "council_decider_invalid")
    authority = scoped_json(decider["authority_ref"], read_roots, excluded)
    require(isinstance(authority, dict), "council_authority_invalid")
    experts = contract["experts"]
    require(isinstance(experts, list) and experts, "council_experts_required")
    expert_ids = []
    for expert in experts:
        shape(expert, EXPERT_FIELDS, "council_expert_invalid")
        require(text(expert["id"]) and text(expert["intent"]),
                "council_expert_invalid")
        independence = expert["independence"]
        shape(independence, INDEPENDENCE_FIELDS, "council_expert_invalid")
        require(all(type(v) is bool for v in independence.values()),
                "council_expert_invalid")
        expert_ids.append(expert["id"])
    require(len(set(expert_ids)) == len(expert_ids), "council_duplicate_expert")
    criteria = contract["criteria"]
    require(isinstance(criteria, list) and criteria
            and all(text(v) for v in criteria), "council_criteria_required")
    policy = contract["policy"]
    shape(policy, POLICY_FIELDS, "council_policy_invalid")
    require(policy["spec"] in POLICY_SPECS
            and type(policy["max_workers"]) is int and policy["max_workers"] > 0
            and type(policy["max_active_redivergences"]) is int
            and policy["max_active_redivergences"] >= 0
            and policy["max_active_redivergences"]
            <= {"quick": 0, "standard": 1, "deep": 3}[policy["spec"]],
            "council_policy_invalid")
    for key in ("expert_net_token_budget", "system_total_token_budget",
                "cost_budget"):
        require(policy[key] is None
                or type(policy[key]) is int and policy[key] >= 0,
                "council_policy_invalid")
    if policy["deadline"] is not None:
        timestamp(policy["deadline"])
    references(topic["known_evidence"], read_roots, excluded, nonempty=False)
    validate_ref(contract["baseline"])
    scoped_refs([contract["baseline"]], [Path(r) for r in read_roots],
                [Path(p) for p in excluded])
    require(isinstance(parse(pinned(contract["baseline"])), dict),
            "council_baseline_invalid")
    acceptance = scoped_json(contract["acceptance"], read_roots, excluded)
    shape(acceptance, {"requirements"}, "council_acceptance_invalid")
    requirements = acceptance["requirements"]
    require(isinstance(requirements, list) and requirements,
            "council_requirements_required")
    ids = []
    for row in requirements:
        require(isinstance(row, dict)
                and REQUIREMENT_FIELDS - {"manual_method"} <= set(row)
                and set(row) <= REQUIREMENT_FIELDS
                and text(row["id"]) and row["stage"] in STAGES
                and text(row["specs"])
                and row["verification"] in ("record", "manual"),
                "council_requirement_invalid")
        if row["verification"] == "manual":
            require(text(row.get("manual_method")), "council_manual_method_required")
        else:
            require("manual_method" not in row, "council_requirement_invalid")
        ids.append(row["id"])
    require(len(set(ids)) == len(ids), "council_duplicate_requirement")
    return contract


def snapshot_hash(ref):
    return digest(canonical(parse(pinned(ref))))


def load_snapshot(ref, evidence_root):
    record = root_json(ref, evidence_root)
    shape(record, SNAPSHOT_FIELDS, "council_snapshot_invalid")
    require(type(record["schema_version"]) is int
            and record["schema_version"] == 1
            and text(record["snapshot_id"])
            and type(record["seq"]) is int and record["seq"] > 0
            and record["stage"] in STAGES
            and record["delivery_mode"] in DELIVERY_MODES,
            "council_snapshot_invalid")
    return record


def load_draft(ref, evidence_root):
    record = root_json(ref, evidence_root)
    shape(record, DRAFT_FIELDS, "council_draft_invalid")
    require(type(record["schema_version"]) is int
            and record["schema_version"] == 1
            and text(record["expert"]) and text(record["idea_id"])
            and text(record["text"]), "council_draft_invalid")
    return record


def load_proposal(ref, evidence_root):
    record = root_json(ref, evidence_root)
    shape(record, PROPOSAL_FIELDS, "council_proposal_invalid")
    require(type(record["schema_version"]) is int
            and record["schema_version"] == 1
            and text(record["proposal_id"])
            and type(record["version"]) is int and record["version"] > 0,
            "council_proposal_invalid")
    return record


def load_review(item, evidence_root):
    """A review is a pinned file ref or an inline exact-7-key record."""
    if isinstance(item, dict) and set(item) == {"path", "sha256"}:
        validate_ref(item)
        require(inside(path(item["path"]), [evidence_root]),
                "council_evidence_outside_root")
        record = parse(pinned(item))
        require(isinstance(record, dict), "council_review_invalid")
        return record, item
    shape(item, REVIEW_FIELDS, "council_review_invalid")
    return item, None


def load_redivergence(ref, evidence_root):
    record = root_json(ref, evidence_root)
    shape(record, REDIVERGENCE_FIELDS, "council_redivergence_invalid")
    require(type(record["schema_version"]) is int
            and record["schema_version"] == 1
            and text(record["id"])
            and type(record["seq"]) is int and record["seq"] > 0
            and type(record["consumed"]) is int and record["consumed"] > 0
            and type(record["max_active_redivergences"]) is int
            and record["max_active_redivergences"] >= 0
            and text(record["proposer"]) and text(record["falsifiable_check"]),
            "council_redivergence_invalid")
    return record


def validate_snapshot(record, contract, draft_refs, bound_refs):
    participants = record["participants"]
    require(isinstance(participants, list) and participants,
            "council_snapshot_invalid")
    expert_ids = {e["id"] for e in contract["experts"]}
    seen_experts = set()
    for row in participants:
        shape(row, PARTICIPANT_FIELDS, "council_snapshot_invalid")
        require(row["expert"] in expert_ids
                and all(text(row[k]) for k in
                        ("native_task", "dispatch", "terminal", "session"))
                and type(row["context_exposed"]) is bool,
                "council_snapshot_invalid")
        require(row["expert"] not in seen_experts, "council_duplicate_participant")
        seen_experts.add(row["expert"])
        references(row["visible_inputs"], contract["scope"]["read_roots"],
                   contract["scope"]["exclude_paths"], nonempty=False)
    records = record["records"]
    shape(records, SNAPSHOT_RECORDS_FIELDS, "council_snapshot_invalid")
    for key in ("blind_drafts", "proposals", "open_points"):
        require(isinstance(records[key], list), "council_snapshot_invalid")
    for item in records["blind_drafts"]:
        validate_ref(item)
        require(ref_key(item) in draft_refs, "council_draft_unbound")
    if records["public_snapshot"] is not None:
        validate_ref(records["public_snapshot"])
        require(inside(path(records["public_snapshot"]["path"]),
                       [contract["evidence_root"]]),
                "council_evidence_outside_root")
        require(isinstance(parse(pinned(records["public_snapshot"])), dict),
                "council_public_snapshot_invalid")
    for item in records["proposals"]:
        validate_ref(item)
        require(ref_key(item) in bound_refs["proposals"],
                "council_proposal_unbound")
    for item in records["open_points"]:
        root_json(item, contract["evidence_root"])
    if record["stage"] == "blind_drafts":
        require(record["delivery_mode"] in ("mailbox_only", "isolated_file"),
                "council_blind_delivery_unisolated")
    action = record["next_action"]
    shape(action, NEXT_ACTION_FIELDS, "council_next_action_invalid")
    require(text(action["reason"]) and text(action["expected_change"])
            and isinstance(action["participants"], list)
            and action["participants"]
            and all(p in expert_ids for p in action["participants"]),
            "council_next_action_invalid")
    if record["prev"] is not None:
        require(ref_key(record["prev"]) in bound_refs["snapshots"],
                "council_snapshot_prev_unbound")


def check_exposure(snaps):
    """Derive which participant records must admit context exposure.

    The (terminal, session) pair is the context identity: rebinding it to a
    different expert or dispatch, reusing a terminal or session under another
    context, all require the record to say context_exposed: true. A voluntary
    true is always allowed; a required-but-false claim is rejected.
    """
    pair_owner, term_owner, sess_owner = {}, {}, {}
    for item in snaps:
        for row in item["record"]["participants"]:
            ctx = (row["expert"], row["dispatch"])
            pair = (row["terminal"], row["session"])
            required = ((pair in pair_owner and pair_owner[pair] != ctx)
                        or (row["terminal"] in term_owner
                            and term_owner[row["terminal"]] != ctx)
                        or (row["session"] in sess_owner
                            and sess_owner[row["session"]] != ctx))
            require(not required or row["context_exposed"],
                    "council_context_exposure_underreported")
            pair_owner.setdefault(pair, ctx)
            term_owner.setdefault(row["terminal"], ctx)
            sess_owner.setdefault(row["session"], ctx)


def independent_blind_drafters(snaps, drafts_by_ref):
    """Experts whose blind draft counts as independent (context_exposed false)."""
    counted = set()
    for item in snaps:
        record = item["record"]
        if record["stage"] != "blind_drafts":
            continue
        participants = {row["expert"]: row for row in record["participants"]}
        for ref in record["records"]["blind_drafts"]:
            draft = drafts_by_ref[ref_key(ref)]
            if not participants[draft["expert"]]["context_exposed"]:
                counted.add(draft["expert"])
    return counted


def _common_ancestor(paths):
    current = Path(paths[0]).parent
    for item in paths[1:]:
        other = Path(item).parent
        while other != current and not other.is_relative_to(current):
            current = current.parent
    return current


def blind_draft_isolation(snaps, drafts_by_ref):
    """Blind-stage drafts must not leak into visible inputs or shared dirs."""
    draft_keys = {ref_key(ref) for item in snaps
                  for ref in item["record"]["records"]["blind_drafts"]}
    for item in snaps:
        record = item["record"]
        if record["stage"] != "blind_drafts":
            continue
        for row in record["participants"]:
            leaked = [ref for ref in row["visible_inputs"]
                      if ref_key(ref) in draft_keys]
            require(not leaked, "council_blind_input_leak")
        if record["delivery_mode"] != "isolated_file":
            continue
        by_expert = {}
        for ref in record["records"]["blind_drafts"]:
            draft = drafts_by_ref[ref_key(ref)]
            by_expert.setdefault(draft["expert"], []).append(ref["path"])
        dirs = {expert: _common_ancestor(paths_)
                for expert, paths_ in by_expert.items()}
        experts = sorted(dirs)
        for i, left in enumerate(experts):
            for right in experts[i + 1:]:
                a, b = dirs[left], dirs[right]
                require(not (a == b or a.is_relative_to(b)
                             or b.is_relative_to(a)),
                        "council_isolated_file_not_private")
        for expert in experts:
            for target in [dirs[expert], *by_expert[expert]]:
                require(stat.S_IMODE(os.stat(target).st_mode) & 0o077 == 0,
                        "council_isolated_file_not_private")


def derive_signoffs(proposals, snaps_by_ref, redic):
    """Recompute per-version signoff validity from reviews and redivergences."""
    snap_seq = {key: item["record"]["seq"] for key, item in snaps_by_ref.items()}
    seen_terms, seen_sess, fresh_at = set(), set(), {}
    for item in sorted(snaps_by_ref.values(),
                       key=lambda row: row["record"]["seq"]):
        fresh_at[item["record"]["seq"]] = (set(seen_terms), set(seen_sess))
        for row in item["record"]["participants"]:
            seen_terms.add(row["terminal"])
            seen_sess.add(row["session"])
    children = {ref_key(item["record"]["parent"]) for item in proposals
                if item["record"]["parent"] is not None}
    invalidators = {}
    for rd in redic:
        for pid in rd["scope"]:
            invalidators.setdefault(pid, []).append(rd)
    derived = []
    for item in proposals:
        record = item["record"]
        bound = snaps_by_ref[ref_key(record["snapshot"])]
        participants = {row["expert"]: row
                        for row in bound["record"]["participants"]}
        prior_terms, prior_sess = fresh_at[bound["record"]["seq"]]
        eligible = []
        for review, _ref in item["reviews"]:
            row = participants.get(review["reviewer"])
            if row is not None and not row["context_exposed"]:
                fresh = (row["terminal"] not in prior_terms
                         and row["session"] not in prior_sess)
                eligible.append((review["reviewed_at"], review["reviewer"],
                                 row, review["verdict"], fresh))
        eligible.sort(key=lambda row: (row[0], row[1]))
        signers, used_pairs, all_reviewers = set(), set(), set()
        for _at, reviewer, row, verdict, fresh in eligible:
            all_reviewers.add(reviewer)
            if verdict != "approved" or not fresh:
                continue
            pair = (row["terminal"], row["session"])
            if pair in used_pairs:
                continue
            used_pairs.add(pair)
            signers.add(reviewer)
        hits = [rd for rd in invalidators.get(record["proposal_id"], [])
                if rd["seq"] > snap_seq[ref_key(record["snapshot"])]]
        if hits:
            hits.sort(key=lambda rd: (rd["seq"], rd["id"]))
            valid, reason = False, f"redivergence-{hits[0]['id']}-invalidated"
        elif ref_key(item["ref"]) in children:
            valid, reason = False, "superseded-by-version"
        elif len(signers) < 2:
            valid, reason = False, "insufficient-independent-reviews"
        else:
            valid, reason = True, "current-version-same-snapshot"
        derived.append({"proposal_id": record["proposal_id"],
                        "version": record["version"],
                        "reviewers": sorted(all_reviewers),
                        "valid_for_current": valid, "reason": reason})
    derived.sort(key=lambda row: (row["proposal_id"], row["version"]))
    return derived, {(row["proposal_id"], row["version"]): row for row in derived}


def check(binding, startup, source_ref, *, current=False):
    """Recompute the council receipt; any inconsistent record raises."""
    contract = validate_binding(binding, startup)
    scope = contract["scope"]
    roots, excluded = scope["read_roots"], scope["exclude_paths"]
    evidence_root = path(contract["evidence_root"], directory=True)
    validate_ref(source_ref)
    require(inside(path(source_ref["path"]), startup["observation"]["roots"]),
            "tui_domain_evidence_outside_roots")
    require(inside(path(source_ref["path"]), [evidence_root]),
            "council_evidence_outside_root")
    source = scoped_json(source_ref, roots, excluded)
    unreviewed = source.pop("unreviewed_versions", None)
    shape(source, SOURCE_FIELDS, "council_source_invalid")
    require(type(source["schema_version"]) is int
            and source["schema_version"] == 1
            and source["adapter"] == ADAPTER
            and source["decision_id"] == contract["decision_id"]
            and source["contract_sha256"] == binding["contract"]["sha256"]
            and source["deliverable"] == contract["deliverable"]
            and (source["terminal"] is None
                 or source["terminal"] in TERMINALS),
            "council_source_binding_mismatch")
    observed = timestamp(source["observed_at"])
    require(observed <= timestamp(now()), "council_future_observation")

    snap_items = source["snapshots"]
    require(isinstance(snap_items, list) and snap_items,
            "council_snapshots_required")
    snaps = []
    seen_ids, seen_seqs = set(), set()
    snap_ref_keys = set()
    for ref in snap_items:
        record = load_snapshot(ref, evidence_root)
        require(record["snapshot_id"] not in seen_ids
                and record["seq"] not in seen_seqs, "council_duplicate_snapshot")
        seen_ids.add(record["snapshot_id"])
        seen_seqs.add(record["seq"])
        snap_ref_keys.add(ref_key(ref))
        snaps.append({"ref": ref, "record": record})
    snaps.sort(key=lambda item: item["record"]["seq"])
    for index, item in enumerate(snaps):
        prev = item["record"]["prev"]
        if index == 0:
            require(prev is None, "council_snapshot_chain_invalid")
        else:
            require(prev is not None
                    and ref_key(prev) == ref_key(snaps[index - 1]["ref"]),
                    "council_snapshot_chain_invalid")
    snap_seqs = {item["record"]["seq"] for item in snaps}

    proposal_items = source["proposals"]
    require(isinstance(proposal_items, list)
            and (proposal_items or source["terminal"] is None),
            "council_proposals_required")
    proposals = []
    prop_pairs = set()
    prop_ref_keys = set()
    for ref in proposal_items:
        record = load_proposal(ref, evidence_root)
        pair = (record["proposal_id"], record["version"])
        require(pair not in prop_pairs, "council_duplicate_proposal")
        prop_pairs.add(pair)
        prop_ref_keys.add(ref_key(ref))
        proposals.append({"ref": ref, "record": record, "reviews": []})
    by_ref = {ref_key(item["ref"]): item for item in proposals}
    expert_ids = {e["id"] for e in contract["experts"]}
    for item in proposals:
        record = item["record"]
        validate_ref(record["snapshot"])
        require(ref_key(record["snapshot"]) in snap_ref_keys,
                "council_proposal_snapshot_unbound")
        if record["version"] == 1:
            require(record["parent"] is None, "council_proposal_parent_invalid")
        else:
            validate_ref(record["parent"])
            parent = by_ref.get(ref_key(record["parent"]))
            require(parent is not None
                    and parent["record"]["version"] == record["version"] - 1,
                    "council_proposal_parent_invalid")
        require(isinstance(record["source_ideas"], list)
                and record["source_ideas"], "council_source_ideas_required")
        for idea in record["source_ideas"]:
            shape(idea, SOURCE_IDEA_FIELDS, "council_source_idea_invalid")
            require(text(idea["idea_id"])
                    and idea["author"] in expert_ids,
                    "council_source_idea_invalid")
        cap = REVISION_AUTHOR_CAP[contract["policy"]["spec"]]
        require(isinstance(record["revision_authors"], list)
                and record["revision_authors"]
                and len(set(record["revision_authors"]))
                == len(record["revision_authors"])
                and all(a in expert_ids for a in record["revision_authors"])
                and (cap is None or len(record["revision_authors"]) <= cap),
                "council_revision_authors_invalid")
        references(record["claims"], [evidence_root], excluded, nonempty=True)
        references(record["counterexamples"], [evidence_root], excluded,
                   nonempty=False)
        changes = record["changes"]
        shape(changes, CHANGES_FIELDS, "council_changes_invalid")
        require(text(changes["scope"]) and text(changes["benefits"])
                and text(changes["costs"]), "council_changes_invalid")
        references(changes["evidence"], [evidence_root], excluded, nonempty=False)
        require(isinstance(record["reviews"], list), "council_reviews_invalid")

    draft_refs, drafts_by_ref, drafts_by_idea = set(), {}, {}
    seen_ideas = set()
    for item in snaps:
        participants = {row["expert"] for row in item["record"]["participants"]}
        for ref in item["record"]["records"]["blind_drafts"]:
            require(ref_key(ref) not in draft_refs, "council_duplicate_draft")
            draft_refs.add(ref_key(ref))
            draft = load_draft(ref, evidence_root)
            require(draft["expert"] in participants,
                    "council_draft_author_not_participant")
            require(draft["idea_id"] not in seen_ideas,
                    "council_duplicate_idea")
            seen_ideas.add(draft["idea_id"])
            drafts_by_ref[ref_key(ref)] = draft
            key = (ref_key(item["ref"]), draft["expert"], draft["idea_id"])
            require(key not in drafts_by_idea, "council_duplicate_draft")
            drafts_by_idea[key] = draft
    for item in proposals:
        for idea in item["record"]["source_ideas"]:
            validate_ref(idea["snapshot_ref"])
            require(ref_key(idea["snapshot_ref"]) in snap_ref_keys,
                    "council_source_idea_untraced")
            require((ref_key(idea["snapshot_ref"]), idea["author"],
                     idea["idea_id"]) in drafts_by_idea,
                    "council_source_idea_untraced")

    bound_refs = {"snapshots": snap_ref_keys, "proposals": prop_ref_keys}
    for item in snaps:
        validate_snapshot(item["record"], contract, draft_refs, bound_refs)
    check_exposure(snaps)
    blind_draft_isolation(snaps, drafts_by_ref)
    require(any(item["record"]["stage"] == "blind_drafts" for item in snaps),
            "council_blind_drafts_required")
    require(independent_blind_drafters(snaps, drafts_by_ref) == expert_ids,
            "council_independent_draft_required")

    review_refs, seen_reviews = set(), set()
    for item in proposals:
        record = item["record"]
        bound = snaps_by_ref_lookup(snaps, record["snapshot"])
        participants = {row["expert"]: row
                        for row in bound["record"]["participants"]}
        expected_hash = snapshot_hash(record["snapshot"])
        for entry in record["reviews"]:
            review, review_ref = load_review(entry, evidence_root)
            shape(review, REVIEW_FIELDS, "council_review_invalid")
            require(text(review["reviewer"])
                    and review["reviewer"] in expert_ids
                    and text(review["proposal_id"])
                    and type(review["version"]) is int
                    and sha(review["snapshot_sha256"])
                    and review["verdict"] in VERDICTS
                    and isinstance(review["findings"], list)
                    and all(text(v) for v in review["findings"]),
                    "council_review_invalid")
            timestamp(review["reviewed_at"])
            require(review["proposal_id"] == record["proposal_id"],
                    "council_review_proposal_mismatch")
            require(review["version"] == record["version"],
                    "council_review_version_mismatch")
            require(review["snapshot_sha256"] == expected_hash,
                    "council_review_snapshot_mismatch")
            require(review["reviewer"] in participants,
                    "council_reviewer_not_participant")
            require(review["reviewer"] not in record["revision_authors"],
                    "council_author_self_review")
            key = (review["reviewer"], review["proposal_id"], review["version"])
            require(key not in seen_reviews, "council_duplicate_review")
            seen_reviews.add(key)
            if review_ref is not None:
                review_refs.add(ref_key(review_ref))
            item["reviews"].append((review, review_ref))

    redic = []
    rd_items = source["redivergences"]
    require(isinstance(rd_items, list), "council_redivergences_invalid")
    rd_ids, consumed_total = set(), 0
    proposal_ids = {item["record"]["proposal_id"] for item in proposals}
    for ref in rd_items:
        record = load_redivergence(ref, evidence_root)
        require(record["id"] not in rd_ids, "council_duplicate_redivergence")
        rd_ids.add(record["id"])
        require(record["seq"] in snap_seqs, "council_redivergence_seq_invalid")
        require(record["max_active_redivergences"]
                == contract["policy"]["max_active_redivergences"],
                "council_redivergence_policy_mismatch")
        require(record["proposer"] in expert_ids, "council_redivergence_invalid")
        require(isinstance(record["scope"], list) and record["scope"]
                and all(pid in proposal_ids for pid in record["scope"]),
                "council_redivergence_scope_invalid")
        references(record["invalidated_signoffs"], [evidence_root], excluded,
                   nonempty=False)
        for signoff in record["invalidated_signoffs"]:
            require(ref_key(signoff) in review_refs,
                    "council_signoff_ref_unknown")
        consumed_total += record["consumed"]
        redic.append(record)
    require(consumed_total <= contract["policy"]["max_active_redivergences"],
            "council_redivergence_budget_exceeded")
    counts = source["counts"]
    shape(counts, COUNTS_FIELDS, "council_counts_invalid")
    require(type(counts["round_trips"]) is int and counts["round_trips"] > 0
            and counts["round_trips"] == len(snaps)
            and type(counts["active_redivergences"]) is int
            and counts["active_redivergences"] >= 0
            and counts["active_redivergences"] == consumed_total,
            "council_counts_invalid")

    snaps_by_ref = {ref_key(item["ref"]): item for item in snaps}
    derived, signoff_by_key = derive_signoffs(proposals, snaps_by_ref, redic)
    require(source["terminal"] != "stopped-budget"
            or (isinstance(unreviewed, list) and unreviewed),
            "council_unreviewed_versions_invalid")
    if unreviewed is not None:
        require(isinstance(unreviewed, list)
                and all(isinstance(u, dict)
                        and set(u) == {"proposal_id", "version", "missing"}
                        and text(u["proposal_id"])
                        and type(u["version"]) is int and u["version"] > 0
                        and isinstance(u["missing"], list) and u["missing"]
                        and all(m in expert_ids for m in u["missing"])
                        for u in unreviewed),
                "council_unreviewed_versions_invalid")
        for u in unreviewed:
            signed = signoff_by_key.get((u["proposal_id"], u["version"]))
            require(signed is not None and not signed["valid_for_current"],
                    "council_unreviewed_versions_invalid")
    for row in source["signoff_validity"]:
        shape(row, SIGNOFF_FIELDS, "council_signoff_validity_invalid")
        require(type(row["valid_for_current"]) is bool
                and text(row["reason"])
                and isinstance(row["reviewers"], list)
                and all(r in expert_ids for r in row["reviewers"]),
                "council_signoff_validity_invalid")
    require(canonical(source["signoff_validity"]) == canonical(derived),
            "council_signoff_validity_mismatch")

    acceptance = scoped_json(contract["acceptance"], roots, excluded)
    stage_by_id = {row["id"]: row["stage"]
                   for row in acceptance["requirements"]}
    milestone = source["milestone_history"]
    require(isinstance(milestone, dict), "council_milestone_invalid")
    for stage, entry in milestone.items():
        require(stage in set(stage_by_id.values()),
                "council_milestone_unknown_stage")
        shape(entry, MILESTONE_FIELDS, "council_milestone_invalid")
        require(type(entry["met_at_seq"]) is int
                and entry["met_at_seq"] in snap_seqs,
                "council_milestone_invalid")
        root_json(entry["evidence"], evidence_root)

    projection = source["checkpoint_projection"]
    shape(projection, set(FIELDS), "council_projection_invalid")
    route = checkpoint_route({k: projection[k] for k in FIELDS},
                             {"requirements": acceptance["requirements"]})
    milestone_stages = set(milestone)
    for row in projection["requirements"]:
        stage = stage_by_id[row["id"]]
        if row["status"] == "met":
            require(stage in milestone_stages
                    and milestone[stage]["evidence"]
                    in (row.get("evidence") or []),
                    "council_milestone_evidence_mismatch")
    all_met = route.decision == "complete"
    terminal = source["terminal"]
    if terminal is None:
        require(source["decision_record"] is None,
                "council_in_progress_decision_record")
        require(route.decision in ("continue", "wait"),
                "council_in_progress_projection")
    if terminal == "decided":
        require(all_met, "council_decided_requires_complete_projection")
    elif source["deliverable"] == "choice":
        require(not all_met, "council_unmet_choice_cannot_complete")
    expected = {"insufficient-evidence": "wait",
                "escalate-value-choice": "blocked",
                "stopped-budget": "blocked"}.get(terminal)
    if expected is not None and not (source["deliverable"] == "record" and all_met):
        require(route.decision == expected, "council_terminal_projection_mismatch")

    usage = source["usage"]
    shape(usage, USAGE_FIELDS, "council_usage_invalid")
    require(isinstance(usage["expert_net_tokens"], dict)
            and all(k in expert_ids and type(v) is int and v >= 0
                    for k, v in usage["expert_net_tokens"].items())
            and isinstance(usage["system_total_tokens"], dict)
            and all(text(k) and type(v) is int and v >= 0
                    for k, v in usage["system_total_tokens"].items())
            and isinstance(usage["unknown"], list)
            and all(text(v) for v in usage["unknown"]), "council_usage_invalid")
    for expert in expert_ids:
        if expert not in usage["expert_net_tokens"]:
            require(any(v == f"expert_net_tokens.{expert}"
                        or v.startswith(f"expert_net_tokens.{expert}.")
                        for v in usage["unknown"]),
                    "council_usage_unknown_unrecorded")
    ledger = usage["system_total_tokens"].get("ledger_total")
    require(ledger is None
            or ledger >= sum(usage["expert_net_tokens"].values()),
            "council_budget_reset")
    active_experts = {row["expert"] for item in snaps
                      for row in item["record"]["participants"]}
    for expert in active_experts:
        if usage["expert_net_tokens"].get(expert) == 0:
            require(any(v == f"expert_net_tokens.{expert}"
                        or v.startswith(f"expert_net_tokens.{expert}.")
                        for v in usage["unknown"]),
                    "council_budget_reset")
    prior_ref = source["prior_source"]
    if prior_ref is not None:
        validate_ref(prior_ref)
        require(inside(path(prior_ref["path"]), [evidence_root]),
                "council_evidence_outside_root")
        prior = root_json(prior_ref, evidence_root)
        require(isinstance(prior, dict)
                and prior.get("schema_version") == 1
                and prior.get("adapter") == ADAPTER
                and prior.get("decision_id") == contract["decision_id"]
                and isinstance(prior.get("usage"), dict)
                and isinstance(prior.get("counts"), dict)
                and isinstance(prior.get("milestone_history"), dict),
                "council_prior_source_invalid")
        for group in ("expert_net_tokens", "system_total_tokens"):
            prior_group = prior["usage"].get(group)
            require(isinstance(prior_group, dict),
                    "council_prior_source_invalid")
            for key, value in prior_group.items():
                if key in usage[group]:
                    require(usage[group][key] >= value, "council_budget_reset")
                else:
                    require(any(v == f"{group}.{key}"
                                or v.startswith(f"{group}.{key}.")
                                for v in usage["unknown"]),
                            "council_budget_reset")
        prior_active = prior["counts"].get("active_redivergences", 0)
        require(type(prior_active) is int
                and counts["active_redivergences"] >= prior_active,
                "council_budget_reset")
        for stage, entry in prior["milestone_history"].items():
            prior_seq = entry.get("met_at_seq") if isinstance(entry, dict) \
                else None
            require(type(prior_seq) is int and stage in milestone
                    and milestone[stage]["met_at_seq"] >= prior_seq,
                    "council_budget_reset")

    if terminal == "stopped-budget":
        policy = contract["policy"]
        deadline_hit = (policy["deadline"] is not None
                        and timestamp(policy["deadline"]) <= observed)
        exceeded = False
        if policy["expert_net_token_budget"] is not None \
                and set(usage["expert_net_tokens"]) == expert_ids:
            exceeded = sum(usage["expert_net_tokens"].values()) \
                > policy["expert_net_token_budget"]
        if policy["system_total_token_budget"] is not None:
            exceeded = exceeded or sum(usage["system_total_tokens"].values()) \
                > policy["system_total_token_budget"]
        require(deadline_hit or exceeded, "council_budget_stop_unsubstantiated")

    decision_ref = source["decision_record"]
    if decision_ref is not None:
        record = root_json(decision_ref, evidence_root)
        shape(record, DECISION_FIELDS, "council_decision_record_invalid")
        require(type(record["schema_version"]) is int
                and record["schema_version"] == 1
                and record["decision_id"] == contract["decision_id"]
                and record["terminal"] == terminal
                and isinstance(record["reasons"], list) and record["reasons"]
                and all(text(v) for v in record["reasons"])
                and text(record["owner"])
                and isinstance(record["reopen_conditions"], list)
                and all(text(v) for v in record["reopen_conditions"]),
                "council_decision_record_invalid")
        timestamp(record["recorded_at"])
        selected = record["selected"]
        if terminal == "decided":
            require(selected is not None, "council_decision_selection_required")
        else:
            require(selected is None, "council_premature_selection")
        if isinstance(selected, dict):
            if set(selected) == {"baseline"}:
                require(selected["baseline"] is True, "council_selection_invalid")
            else:
                shape(selected, {"proposal_id", "version"},
                      "council_selection_invalid")
                require(text(selected["proposal_id"])
                        and type(selected["version"]) is int,
                        "council_selection_invalid")
                signed = signoff_by_key.get((selected["proposal_id"],
                                             selected["version"]))
                require(signed is not None, "council_selection_unknown")
                require(terminal != "decided" or signed["valid_for_current"],
                        "council_unreviewed_revision_selected")
    else:
        require(terminal != "decided", "council_decision_record_required")

    open_points = source["open_points"]
    require(isinstance(open_points, list), "council_open_points_invalid")
    for ref in open_points:
        root_json(ref, evidence_root)

    return dict(schema_version=1, adapter=ADAPTER,
                decision_id=contract["decision_id"],
                input={"contract": binding["contract"],
                       "binding_sha256": digest(canonical(binding)),
                       "checker": binding["checker"]},
                check={"consistent": True, "coverage": LIMITS,
                       "open_points": open_points},
                usage=usage, terminal=terminal,
                decision_record=decision_ref,
                checkpoint_projection=projection,
                grants_authority=False)


def snaps_by_ref_lookup(snaps, snapshot_ref):
    for item in snaps:
        if ref_key(item["ref"]) == ref_key(snapshot_ref):
            return item
    raise ValueError("council_proposal_snapshot_unbound")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("startup", "startup-sha256", "source", "source-sha256",
                "output"):
        parser.add_argument("--" + key, required=True)
    args = parser.parse_args(argv)
    try:
        startup_ref = {"path": args.startup, "sha256": args.startup_sha256}
        startup = parse(pinned(startup_ref))
        validate_context(startup)
        result = check(startup["domain_binding"], startup,
                       {"path": args.source, "sha256": args.source_sha256})
        output = location(args.output)
        path(str(output.parent), directory=True)
        contract = scoped_json(startup["domain_binding"]["contract"],
                               startup["observation"]["roots"])
        require(inside(output, [contract["evidence_root"]]),
                "council_receipt_output_outside_evidence_root")
        pinned(startup_ref)
        publish_new(output, result)
    except (ValueError, OSError, KeyError, TypeError, AttributeError) as exc:
        print(canonical(failure(exc, "council_check_failed")).decode())
        return 2
    print(canonical(dict(ok=True, receipt=file_ref(output),
                         grants_authority=False)).decode())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
