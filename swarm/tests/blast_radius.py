"""Turn a diff into the offline modules that can be affected by it.

Why this exists: `tests/run_offline.sh` with no arguments is the only call shape that needs no
thought, so it became the default even when a change touches two files (95 such runs in one
measured session). The missing piece was never speed, it was a cheap and defensible answer to
"which modules does this diff touch?" — so the answer is a command, not a model re-deriving it
with grep.

The radius is deliberately fixed, because three plausible readings of "callers" differ by an
order of magnitude on this tree: `coordinator_launch` has 3 source importers, 18 test importers
and 82 modules in its transitive closure. Escalating silently would make the numbers
unfalsifiable, so only these count:

  (a)  same basename:   `swarm/<m>.py` -> `tests/<area>/test_<m>.py`
  (b)  test imports it: a test module that imports `m` directly
  (b2) one hop back:    a `swarm/*.py` module importing `m`, then that module's (a)+(b)
  (c)  policy:          SHARED_MAP says the radius is wider than any import scan shows
  (d)  test helper:     a changed file under `swarm/tests/` -> the test modules importing it
  (e)  path policy:     a skill bundle path pinned by name (including scripts) -> PATH_MAP
  (f)  nested package:  `swarm/<pkg>/sub/mod.py` -> the radius of the top-level package `<pkg>`,
                        because `imported_modules` records only the top-level import name
  (g)  pinned suite:    PINNED_TESTS names an extra reviewed test module for a source, and
                        IMPORTER_HOP_EXCLUDE drops only the listed (b2) importer hops

(d) exists because a shared fixture is neither a source nor a test module: editing one selected
nothing at all, and the command's only escape was a hand-widened run — the unrepeatable
judgement this tool replaces. It is one hop, like (b), not the closure.

(e) exists because the radius is otherwise a Python import graph, so a *document* or a test
*fixture* looks inert. `skills/incident-triage/**` is not inert: `core.test_incident_triage_skill`
reads those files by path and fails when they drift, so a skill-only diff used to select nothing
and exit 2; the launch-command wrapper fixtures are read by `core.test_launch_delivery` the same
way. A path the tool cannot see is skipped and reported as skipped, never treated as safe — and an
all-skipped diff exits 2, so "nothing selected" still cannot read as a pass.

The transitive closure is excluded on purpose: it is nearly the whole suite, which would turn
every change into a full run — the behaviour this replaces.

Standard library only, like the rest of this directory. Known blind spots, stated here rather than
papered over: dynamic imports and subprocess argv (`python3 <module>.py`) are invisible to an AST
scan, and any path without a (e) mapping is not scanned at all — a test that pins a file by path
stays out of the radius until it is recorded in PATH_MAP. That is why an empty radius is a failure
rather than a pass, and why `run_blast.sh --help` states both.
"""

from __future__ import annotations

import argparse
import ast
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Policy, not measurement. Both modules are imported so widely that an import scan understates
# what a change can break, so the wider radius is stated as data instead of inferred. Narrowing
# either is a review decision; `test_offline_baseline.py` asserts the policy still covers what
# the tree imports, so a policy that stops covering the tree fails instead of passing quietly.
SHARED_MAP: dict[str, tuple[str, ...]] = {
    "coordinator_io": ("*",),
    "blocking_io": ("core.*", "bootstrap.*", "operators.*"),
}

# Reviewed policy for the auto-evolve mentor split. `auto_evolve_mentor` is imported by the
# launch/reconcile/settlement/tick orchestrators, but its contract is owned by the mentored-pair
# suites, which drive it end-to-end through the real tick path. The importer hops below are the
# only (b2) edges this split narrows; direct imports (b), same-basename (a), SHARED_MAP (c) and
# (b2) through any other importer still count, so a future importer is not silently dropped.
IMPORTER_HOP_EXCLUDE: dict[str, frozenset[str]] = {
    "auto_evolve_mentor": frozenset({
        "auto_evolve_launch", "auto_evolve_reconcile",
        "auto_evolve_settlement", "auto_evolve_tick",
        "auto_evolve_mentor_watch",
    }),
}

# Exact test modules a source owns beyond what the import scan can see (same role as a PATH_MAP
# row, for a module whose coverage is a reviewed suite rather than a basename). Stale entries are
# ignored here and caught by `test_blast_radius`, which asserts every pin is a listed module.
PINNED_TESTS: dict[str, tuple[str, ...]] = {
    "auto_evolve_mentor": ("core.test_auto_evolve_mentor_runtime",),
}

# Source modules that no test module reaches. An entry is a reviewed statement that a module is
# untested, never a shortcut. Package markers under `tests/` are not modules: they carry no
# behaviour, so a new test area's `__init__.py` is recorded here instead of demanding a test.
UNTESTED: dict[str, str] = {
    "__init__": "test-area package marker; no behaviour to cover",
    "run_modules": "parallel runner helper; launched as a subprocess, so nothing imports it",
}

# Test modules whose subject is a path-pinned skill bundle (documents or dynamically loaded
# scripts), so the usual "which source does this test reach?" derivation answers nothing. An entry is a reviewed statement that
# the module pins files by path, not a way to excuse a test that lost its subject — `PATH_MAP` must
# also name it, so a doc-only test that stops being reachable fails the invariant instead of
# disappearing from both maps. The DOC_ONLY_TESTS name is historical; it includes path-loaded
# skill scripts outside source_files(). `test_offline_baseline` asserts both directions.
DOC_ONLY_TESTS: dict[str, str] = {
    "core.test_search_discipline_docs":
        "pins root/swarm AGENTS.md, docs/entry-paths.md, docs/design/search-discipline.md and skills/*/SKILL.md by path",
    "core.test_incident_triage_skill":
        "pins skills/incident-triage/** by path; the subject is a document, not a module",
    "core.test_auto_evolve":
        "pins skills/auto-evolve/** by path, including dynamically loaded RPC scripts",
    "core.test_launch_delivery":
        "pins skills/auto-evolve/scripts/launch_delivery.py and its wrapper fixtures by path",
    "core.test_issue_retrospective_report":
        "pins skills/issue-retrospective/** by path (skill contract + report template headings)",
    "core.test_delivery_archive_docs":
        "pins the evidence-archive contract in AGENTS.md, worktree-delivery/ and issue-retrospective/ "
        "(skill text + design §7.3) by path",
    "core.test_worker_brief_docs":
        "pins the Worker brief handoff contract in skills/swarm-orchestration/SKILL.md by path",
    "core.test_peer_swarm_m0_docs":
        "pins the D1 M0 decision record and its parent design (peer-swarm-board.md) by path",
    "core.test_peer_worker_board_block":
        "pins the fixed Board usage block and the documents that must point at it "
        "(worker-board-block.md, worker-board-usage.md, plan-skeleton.md, the E1 prereg and the "
        "design) by path; the subject is prompt text a Worker reads, not a module",
    "core.test_public_repository_boundary":
        "pins the repository's .gitleaks.toml scanner config by path; its reviewed rules and "
        "allowlist are asserted without the opt-in GITLEAKS scanner, so the module has no "
        "importable subject",
    "core.test_task_tier":
        "path-loads skills/auto-evolve/scripts/task_tier.py and rpc.py via importlib, so no "
        "static import reaches the subject; PATH_MAP names both scripts explicitly",
    "core.test_mentor_checkpoint":
        "path-loads skills/mentor-mode/scripts/checkpoint.py via importlib and drives "
        "tests/fixtures/mentor-checkpoint/fake_orca.py as a subprocess; PATH_MAP names both",
}

# Modules under `tests/` that are code rather than fixtures. They are sources for the same reason
# `log_io.py` is: one has a test module of its own, the other is executed. Leaving them out made
# `test_blast_radius` — which covers the selector — look "unexplained" to the invariant that every
# test module has a subject, when what was wrong was the source map.
HELPER_SOURCES: tuple[str, ...] = ("tests/blast_radius.py", "tests/run_modules.py")

# Changes to the runner itself are not module-level: they change how every module is selected
# and reported, so the radius is the whole suite (`*`) or, for the selector only, the test that
# pins the selector's behaviour.
RUNNER_PATHS: dict[str, tuple[str, ...]] = {
    "run_offline.sh": ("*",),
    "run_blast.sh": ("*",),
    "run_modules.py": ("*",),
    "blast_radius.py": ("core.test_offline_baseline", "test_blast_radius"),
}

# Path policy (rule e): repo-relative prefixes whose radius is a test module that reads the file by
# path, not by import. Policy rather than measurement, for the same reason as SHARED_MAP: no AST
# scan can see a document. A prefix that names a module which no longer exists fails closed (the
# change becomes `unmapped`, exit 2) instead of quietly selecting nothing.
#
# Test fixtures are in here too: a fixture is a file a test reads by path, so without a row a diff
# that changes only the fixture would select nothing (the launch-command wrappers are fixtures).
# Root-level files are mapped only when a module under `swarm/tests/` reads them by path: the entry
# document every agent loads, and the scanner config the boundary test pins. `test_blast_radius`
# keeps this a closed allowlist rather than "any root file may be mapped".
PATH_MAP: dict[str, tuple[str, ...]] = {
    "AGENTS.md": ("core.test_search_discipline_docs", "core.test_delivery_archive_docs"),
    ".gitleaks.toml": ("core.test_public_repository_boundary",),
    "swarm/AGENTS.md": ("core.test_search_discipline_docs", "core.test_delivery_archive_docs"),
    "swarm/docs/entry-paths.md": ("core.test_search_discipline_docs",
                                  "core.test_peer_experiment_prereg_docs",
                                  "core.test_peer_worker_board_block"),
    "swarm/docs/design/search-discipline.md": ("core.test_search_discipline_docs",),
    "swarm/docs/design/issue-retrospective.md": ("core.test_delivery_archive_docs",
                                                 "core.test_retrospective_index",
                                                 "core.test_retrospective_automation"),
    "swarm/docs/design/peer-swarm-board.md": ("core.test_peer_swarm_m0_docs",
                                              "core.test_peer_worker_board_block"),
    "swarm/docs/design/peer-swarm-m0-decisions.md": ("core.test_peer_swarm_m0_docs",),
    # Explicit row for the #233 pilot entry point: the same-basename rule would already select
    # its test, the row pins that intent so a rename cannot silently drop the mapping.
    "swarm/delivery_closeout.py": ("core.test_delivery_closeout",),
    "swarm/skills/swarm-orchestration/": ("core.test_search_discipline_docs",
                                           "core.test_worker_brief_docs"),
    "swarm/skills/software-development/": ("core.test_search_discipline_docs",),
    "swarm/skills/test-discipline/": ("core.test_search_discipline_docs",),
    "swarm/skills/compute-gpu/": ("core.test_search_discipline_docs",),
    "swarm/skills/worktree-delivery/": ("core.test_search_discipline_docs",
                                        "core.test_delivery_archive_docs",
                                        "core.test_delivery_closeout"),
    "swarm/skills/incident-triage/": ("core.test_incident_triage_skill", "core.test_search_discipline_docs"),
    "swarm/skills/mentor-mode/": ("core.test_search_discipline_docs",),
    # Longest-prefix wins: the checkpoint helper is path-loaded by
    # core.test_mentor_checkpoint, so its file row carries that module on top of
    # the shared skill radius (same shape as the auto-evolve script rows).
    "swarm/skills/mentor-mode/scripts/checkpoint.py": (
        "core.test_mentor_checkpoint", "core.test_search_discipline_docs"),
    "swarm/skills/orca-local-redeploy/": ("core.test_search_discipline_docs",),
    "swarm/skills/auto-evolve/": ("core.test_auto_evolve", "core.test_auto_evolve_plan",
                                "core.test_launch_delivery",
                                "core.test_search_discipline_docs"),
    # Longest-prefix wins, so these two file rows extend the shared auto-evolve radius with the
    # module that path-loads them (`core.test_task_tier` via importlib, a DOC_ONLY_TESTS entry).
    "swarm/skills/auto-evolve/scripts/task_tier.py": (
        "core.test_auto_evolve", "core.test_auto_evolve_plan", "core.test_launch_delivery",
        "core.test_search_discipline_docs", "core.test_task_tier"),
    "swarm/skills/auto-evolve/scripts/rpc.py": (
        "core.test_auto_evolve", "core.test_auto_evolve_plan", "core.test_launch_delivery",
        "core.test_search_discipline_docs", "core.test_task_tier"),
    "swarm/tests/fixtures/launch-command/": ("core.test_launch_delivery",),
    "swarm/tests/fixtures/mentor-checkpoint/": ("core.test_mentor_checkpoint",),
    # The launch-pin integration test loads these two by path in a Node subprocess, so no AST
    # import reaches them; a fixture-only diff must still run the module that reads them.
    "swarm/tests/fixtures/resolve-worker-launch.mjs": ("core.test_peer_launch_pin_integration",),
    "swarm/tests/fixtures/ts-extension-hooks.mjs": ("core.test_peer_launch_pin_integration",),
    "swarm/docs/peer-swarm/": ("core.test_peer_evaluator_docs", "core.test_peer_evaluator",
                              "core.test_peer_evaluator_candidate",
                              "core.test_peer_evaluator_adapter",
                              "core.test_peer_worker_board_block"),
    # runner.md is read by name in `core.test_peer_runner_docs` and `core.test_peer_experiment_prereg_docs`;
    # the evaluator modules are kept from the directory prefix so a runner-only diff does not narrow.
    "swarm/docs/peer-swarm/runner.md": ("core.test_peer_runner_docs",
                                        "core.test_peer_experiment_prereg_docs",
                                        "core.test_peer_evaluator_docs", "core.test_peer_evaluator",
                                        "core.test_peer_evaluator_candidate",
                                        "core.test_peer_evaluator_adapter"),
    "swarm/docs/peer-swarm/experiment-e1-prereg.md": ("core.test_peer_experiment_prereg_docs",
                                                     "core.test_peer_worker_board_block"),
    "swarm/docs/peer-swarm/plan-skeleton.md": ("core.test_peer_trial_plan_example",
                                               "core.test_peer_worker_board_block"),
    # The block itself is read by path in its document test (and there only): the behaviour suites
    # take the text through the plan prompt, not through a file read. The exact entry wins over the
    # directory prefix, which selects the evaluator-docs modules that do not read this file.
    "swarm/docs/peer-swarm/worker-board-block.md": ("core.test_peer_worker_board_block",),
    "swarm/examples/peer-trial-plan-team.example.json": ("core.test_peer_trial_plan_example",),
    "swarm/examples/peer-trial-plan-independent.example.json": ("core.test_peer_trial_plan_example",),
    # The shared TS/Python contract fixture is read by path on both sides; the Python half is this module.
    "swarm/examples/peer-trial-contract-v2.json": ("core.test_peer_trial_plan_example",),
    # AD1 delivery policy/request contract: the fixture is read by path from Python and TS.
    "swarm/examples/delivery-request-contract-v1.json": (
        "core.test_auto_evolve_delivery_policy",),
    # The example plans pin this config's hash, so a config-only diff must also run the module that
    # recomputes the pin (`core.test_peer_trial_plan_example`), not just the config validator.
    "swarm/examples/peer-evaluator-config.example.json": ("core.test_peer_evaluator_docs",
                                                          "core.test_peer_trial_plan_example"),
    # The M0 eval suite is pinned by path: the bank is data the test reads, and the scorer is
    # loaded through the `evals` package — one prefix keeps question-only diffs from selecting
    # nothing while the package import graph still covers the .py files.
    "swarm/evals/": ("core.test_counterfactual_eval",
                     "core.test_session_benchmark"),
    "swarm/tests/fixtures/peer-evaluator/": ("core.test_peer_evaluator",
                                             "core.test_peer_evaluator_candidate",
                                             "core.test_peer_evaluator_adapter"),
    "swarm/skills/issue-retrospective/": ("core.test_issue_retrospective_report",
                                       "core.test_retrospective_index",
                                       "core.test_retrospective_automation",
                                       "core.test_search_discipline_docs",
                                       "core.test_delivery_archive_docs"),
}


def module_names() -> list[str]:
    """The dotted names `tests/run_offline.sh --list` prints, derived the same way."""
    names: list[str] = []
    for path in sorted(list(ROOT.glob("tests/test*.py")) + list(ROOT.glob("tests/*/test*.py"))):
        area = path.parent.name
        names.append(path.stem if area == "tests" else f"{area}.{path.stem}")
    return names


def imported_modules(path: Path) -> set[str]:
    """Top-level module names a file imports at any depth. Dynamic imports stay invisible."""
    try:
        tree = ast.parse(path.read_text(encoding="utf-8"))
    except SyntaxError:
        return set()
    found: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            found.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            found.add(node.module.split(".")[0])
    return found


def source_files() -> dict[str, Path]:
    """Top-level modules *and* packages: `swarm_ledger/` is a package whose tests import it.

    `HELPER_SOURCES` adds the runner's own code that happens to live under `tests/`: it is a
    subject a test can cover, not a fixture, so it belongs in the same map.
    """
    files = {path.stem: path for path in sorted(ROOT.glob("*.py"))
             if path.name != "run_modules.py"}
    for helper in HELPER_SOURCES:
        path = ROOT / helper
        if path.exists():
            files[path.stem] = path
    for package in sorted(ROOT.glob("*/")):
        if package.name in {"tests", "docs", "examples", "field-guide", "skills"}:
            continue
        if (package / "__init__.py").exists():
            files[package.name] = package
    return files


def policy_matches(name: str, patterns: tuple[str, ...]) -> bool:
    for pattern in patterns:
        if pattern == "*" or pattern == name:
            return True
        if pattern.endswith(".*") and name.startswith(pattern[:-1]):
            return True
    return False


def path_policy_modules(change: str) -> tuple[str, ...]:
    """The modules a bundle path is pinned by (rule e). Longest matching prefix wins."""
    for prefix in sorted(PATH_MAP, key=len, reverse=True):
        if change == prefix or (prefix.endswith("/") and change.startswith(prefix)):
            return PATH_MAP[prefix]
    return ()


class Radius:
    def __init__(self) -> None:
        self.sources = source_files()
        self.tests: dict[str, Path] = {}
        for path in sorted(list(ROOT.glob("tests/test*.py")) + list(ROOT.glob("tests/*/test*.py"))):
            area = path.parent.name
            self.tests[path.stem if area == "tests" else f"{area}.{path.stem}"] = path
        self.available = set(module_names())
        self.test_imports = {name: {imported.split(".")[-1] for imported in imported_modules(path)}
                             for name, path in self.tests.items()}
        # A package's own imports are its `__init__.py`: reading the directory is not a file.
        self.source_imports = {
            name: {imported.split(".")[-1] for imported in
                   imported_modules(path if path.is_file() else path / "__init__.py")}
            for name, path in self.sources.items()}
        self.same_basename: dict[str, str] = {}
        for test_name, path in self.tests.items():
            base = path.stem[len("test_"):]
            if base in self.sources:
                self.same_basename[base] = test_name
        self.importers: dict[str, set[str]] = {}
        for module, imports in self.source_imports.items():
            for imported in imports:
                if imported in self.sources:
                    self.importers.setdefault(imported, set()).add(module)

    def tests_for_source(self, module: str) -> dict[str, str]:
        """Selected test modules, keyed by the reason they are in the radius."""
        reasons: dict[str, str] = {}
        pair = self.same_basename.get(module)
        if pair:
            reasons[pair] = "a"
        for test_name, imports in self.test_imports.items():
            if module in imports:
                reasons.setdefault(test_name, "b")
        excluded_importers = IMPORTER_HOP_EXCLUDE.get(module, frozenset())
        for importer in self.importers.get(module, set()) - excluded_importers:
            pair = self.same_basename.get(importer)
            if pair:
                reasons.setdefault(pair, "b2")
            for test_name, imports in self.test_imports.items():
                if importer in imports:
                    reasons.setdefault(test_name, "b2")
        for shared, patterns in SHARED_MAP.items():
            if module == shared:
                for name in self.available:
                    if policy_matches(name, patterns):
                        reasons.setdefault(name, "c")
        for test_name in PINNED_TESTS.get(module, ()):
            if test_name in self.available:
                reasons.setdefault(test_name, "p")
        return reasons

    def tests_for_helper(self, path: Path) -> dict[str, str]:
        """A changed helper under `tests/` selects the test modules that import it by name.

        Why: `tests/offline_env.py` and the `*_fixture.py` files are neither source modules nor
        test modules, so before this they mapped to nothing and the command failed closed. It is
        one hop, because a helper's importers are the modules that can actually be affected.
        """
        return {test_name: "helper" for test_name, imports in self.test_imports.items()
                if path.stem in imports}

    def tests_for_test(self, module: str) -> dict[str, str]:
        """A test change selects itself and the same-basename tests of what it imports.

        Why not the full source radius here: every test file imports `coordinator_io`, so reusing
        `tests_for_source` would turn any test edit into three quarters of the suite — the very
        widening this tool exists to replace.
        """
        reasons: dict[str, str] = {module: "self"} if module in self.available else {}
        for imported in self.test_imports.get(module, set()):
            pair = self.same_basename.get(imported)
            if pair:
                reasons.setdefault(pair, "a")
        return reasons


def changed_paths(range_spec: str) -> list[str]:
    completed = subprocess.run(["git", "diff", "--name-only", range_spec],
                               cwd=ROOT.parent, capture_output=True, text=True)
    if completed.returncode != 0:
        raise SystemExit(f"git diff --name-only {range_spec} failed: {completed.stderr.strip()}")
    return [line.strip() for line in completed.stdout.splitlines() if line.strip()]


def select(range_spec: str) -> tuple[dict[str, dict[str, str]], list[str], list[str]]:
    """Return (change -> {module: reason}, skipped changes, unmapped changes)."""
    radius = Radius()
    selection: dict[str, dict[str, str]] = {}
    skipped: list[str] = []
    removed: list[str] = []
    unmapped: list[str] = []
    for change in changed_paths(range_spec):
        path = Path(change)
        name = path.stem
        if str(path).startswith("swarm/tests/") and path.name.startswith("test_") and path.suffix == ".py":
            area = path.parent.name
            reasons = radius.tests_for_test(f"{area}.{name}" if area != "tests" else name)
        elif str(path).startswith("swarm/tests/") and path.name in RUNNER_PATHS:
            patterns = RUNNER_PATHS[path.name]
            reasons = {module: "runner" for module in radius.available
                       if policy_matches(module, patterns)}
        elif mapped := path_policy_modules(change):
            # Skill scripts can be loaded by path rather than import. Apply the explicit path
            # policy before the generic Python/helper fallback; a stale mapping still fails closed.
            reasons = {module: "path" for module in mapped if module in radius.available}
        elif str(path).startswith("swarm/tests/"):
            reasons = radius.tests_for_helper(path)
        elif str(path).startswith("swarm/") and path.suffix == ".py" and name in radius.sources:
            reasons = radius.tests_for_source(name)
        elif str(path).startswith("swarm/") and path.suffix == ".py":
            # A module inside a package belongs to its *top-level* package: nested board/adapter
            # modules under `swarm/peer_swarm/adapters/` are reached through the same tests as the
            # package itself. `path.parent.name` answered "adapters", which is not a source.
            package = path.parts[1] if len(path.parts) > 2 else path.stem
            reasons = radius.tests_for_source(package) if package in radius.sources else {}
        else:
            skipped.append(change)
            continue
        if reasons:
            selection[change] = reasons
        elif not (ROOT.parent / change).exists():
            # A deleted file has no module left to run: the removal *is* the change, and the modules
            # that used it are selected by their own diffs. Reporting it as unmapped would make every
            # deletion pass look like a broken selector.
            # Resolved against the repository root, not the caller's cwd: `git diff` above runs in
            # `ROOT.parent`, so a bare `Path(change)` is false for every existing file when the
            # tool is invoked from `swarm/` and "existing but unmapped" would be misreported as
            # "deleted".
            removed.append(change)
        elif name in UNTESTED:
            skipped.append(change)
        else:
            unmapped.append(change)
    return selection, skipped, removed, unmapped


def describe(reasons: dict[str, str], total: int) -> str:
    """One line per changed file, collapsed when the radius is most of the suite."""
    if len(reasons) > 12:
        by_reason: dict[str, int] = {}
        for reason in reasons.values():
            by_reason[reason] = by_reason.get(reason, 0) + 1
        detail = ", ".join(f"{count} x {reason}" for reason, count in sorted(by_reason.items()))
        return f"{len(reasons)}/{total} modules ({detail}); --json for the names"
    return ", ".join(f"{module} ({reason})" for module, reason in sorted(reasons.items()))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--range", required=True, dest="range_spec",
                        help="a revision or range passed to `git diff --name-only`")
    parser.add_argument("--json", action="store_true", help="print only the machine-readable result")
    args = parser.parse_args(argv)

    if not changed_paths(args.range_spec):
        print(f"selection: 0/0 modules — nothing changed in {args.range_spec}", file=sys.stderr)
        return 2
    selection, skipped, removed, unmapped = select(args.range_spec)
    modules = sorted({module for reasons in selection.values() for module in reasons})
    total = len(module_names())
    if args.json:
        # Human lines go to stderr so the wrapper can capture stdout as one JSON object; without
        # that split it would have to run the scan twice and could report a different selection.
        for change, reasons in selection.items():
            print(f"selection: {change} -> {describe(reasons, total)}", file=sys.stderr)
        for change in skipped:
            print(f"selection: {change} -> skipped (not a scanned source or test module)",
                  file=sys.stderr)
        for change in removed:
            print(f"selection: {change} -> removed (nothing left to run)", file=sys.stderr)
        print(f"selection: {len(modules)}/{total} modules", file=sys.stderr)
        print(json.dumps({"modules": modules, "unmapped": unmapped, "skipped": skipped,
                          "removed": removed}))
        if unmapped:
            for change in unmapped:
                print(f"run_blast.sh: no test module reaches {change}; add one, or record it in "
                      f"UNTESTED", file=sys.stderr)
            return 2
        return 2 if not modules else 0
    for change, reasons in selection.items():
        print(f"selection: {change} -> {describe(reasons, total)}")
    for change in skipped:
        print(f"selection: {change} -> skipped (not a scanned source or test module)")
    print(f"selection: {len(modules)}/{total} modules")
    if unmapped:
        for change in unmapped:
            print(f"run_blast.sh: no test module reaches {change}; add one, or record it in UNTESTED",
                  file=sys.stderr)
        return 2
    if not modules:
        print(f"selection: 0 modules — nothing in {args.range_spec} maps to a test module",
              file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
