#!/usr/bin/env python3
"""Generate and check a `peer-compose-host-v1` policy document (issue #187).

Why this exists: the host policy is short, but three of its values are content hashes and two are
host facts. Hand-copying a jsonc skeleton gets one of them wrong, and the host reports the result as
a single `policy_invalid` plus a field path, so finding the mistake is the expensive part. This tool
computes what the host will compute, and refuses to write a half-filled document.

What it derives, and what it never derives:

| value | this tool |
| --- | --- |
| `schedulerPolicies[].sha256` | reads the pinned file and hashes its bytes |
| `approvedGrants[].record.sha256` | reads the existing grant record and hashes its bytes; **never mints** |
| `repos[].repoPath` | `git -C <dir> rev-parse --show-toplevel`, only with `--pin-paths` |
| `repos[].workspaceRoot` | `--workspace-dir` through the POSIX branch of `computeWorkspaceRoot`, only with `--pin-paths` |
| `repos[].scaffoldSha` | only what you pass; `null` by default, and `null` is never `baseSha` |
| `repos[].scaffolds[]` | copied from a candidate file; format and commit reachability only — this tool prepares no candidate |
| preset `runtime.agent` / `runtime.model` | must be in the preset file: there is no default model |

Modes:

  --check POLICY      read-only. Structure, hash and path checks plus the notes the host itself
                      computes (derived paths, scaffold absence, empty presets). Exits non-zero
                      when the document is not usable, and says which field and which repair.
  (default)           generation, dry run: prints the document to stdout and the notes to stderr.
  --write             also writes it to --output. An existing different file needs --force.

Exit codes: 0 usable; 2 usage; 10 a field is missing or malformed; 11 the document still contains a
placeholder; 12 a path does not hold (missing, relative, unreadable, or an occupied destination).
When several apply the first of 11, 12, 10 wins: fill the values in before judging the paths.

Division of validation (also the runbook rule):

  this tool   structure (the fields the host schema requires), content hashes, local paths.
  the host    everything else. `orchestration.peerComposeOptions` returns `gaps[]`, and the zod
              schema in `orca/src/shared/peer-compose.ts` is the only authority. This tool does not
              restate that schema; a document it accepts is a document worth asking the host about,
              not an approved deployment.

It never writes `PEER_COMPOSE_HOST_POLICY` into any environment. It prints the variable and the file
path for a deployer to confirm, because setting it is a deployment action, not a generation step.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import posixpath
import re
import stat
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

SCHEMA_VERSION = 1
ENV_NAME = "PEER_COMPOSE_HOST_POLICY"
# Keep in sync with Orca's peer-compose-policy.ts. Use the execution account's home in both.
DEFAULT_POLICY_PATH = Path(".config/swarm/peer-compose-host-v1.json")

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_INSTALL_PENDING = 3
EXIT_STRUCTURE = 10
EXIT_PLACEHOLDER = 11
EXIT_PATH = 12

PLACEHOLDER = "placeholder"
PATH = "path"
STRUCTURE = "structure"
_EXIT_FOR = {PLACEHOLDER: EXIT_PLACEHOLDER, PATH: EXIT_PATH, STRUCTURE: EXIT_STRUCTURE}
_EXIT_ORDER = (PLACEHOLDER, PATH, STRUCTURE)

# The host's own limits (`PEER_COMPOSE_MAX_*` in orca/src/shared/peer-compose.ts). They are repeated
# here as a convenience check, not as the authority: a value over the limit is reported by the host
# with the same field path, so a drift only ever costs a second look.
MAX_REPOS = 64
MAX_PRESETS = 32
MAX_GRANTS = 64
MAX_SCHEDULERS = 16

HEX40 = re.compile(r"^[0-9a-f]{40}$")
HEX64 = re.compile(r"^[0-9a-f]{64}$")
UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
SAFE_ID = re.compile(r"^[A-Za-z0-9._-]+$")
AGENT_ID = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
MODEL_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:+@/-]{0,127}$")
WINDOWS_ABSOLUTE = re.compile(r"^[A-Za-z]:[\\/]")

TOP_LEVEL_KEYS = ("schemaVersion", "policyId", "archiveRoot", "schedulerPolicies", "repos",
                  "presets", "approvedGrants")
REPO_KEYS = ("repoId", "repoPath", "workspaceRoot", "scaffoldSha", "scaffolds")
SCAFFOLD_KEYS = ("scaffoldId", "label", "sha", "sourceBaseSha", "default")
MAX_SCAFFOLDS = 64
PRESET_KEYS = ("presetId", "label", "runtime", "peers", "boardSuggested", "durationMinutes",
               "limits", "budget", "evaluator", "selection")
RUNTIME_KEYS = ("cli", "agent", "model", "effort", "backendVariant")
REF_KEYS = ("path", "sha256")

# A document that still contains one of these is not a document: it is the skeleton from
# docs/design/peer-task-launch/m0-contracts.md §3 with values not yet decided. Detected in the raw
# text before parsing, because the documented skeleton is not even valid JSON (`"<40 hex>" | null`).
_PLACEHOLDER_PATTERNS = (
    (re.compile(r"<[^<>\n]{0,120}>"), "an angle-bracket placeholder"),
    (re.compile(r"\bPLACEHOLDER\b", re.IGNORECASE), "a PLACEHOLDER marker"),
    (re.compile(r"\b(?:TODO|TBD|FIXME)\b", re.IGNORECASE), "an unfinished-value marker"),
    (re.compile(r'"\s*:\s*"[^"\n]*(?:\u2026|\.\.\.)[^"\n]*"'), "an ellipsis standing in for a value"),
)


class GitError(Exception):
    """`git` could not answer, and the repair is stated by the caller."""


class Report:
    """Collected problems and notes for one run.

    Problems carry a field path and a repair; notes are host facts worth printing but not worth
    failing over (the host, not this tool, decides what a mismatch means).
    """

    def __init__(self) -> None:
        self.problems: list[tuple[str, str, str, str]] = []
        self.notes: list[str] = []

    def problem(self, kind: str, field: str, message: str, fix: str) -> None:
        self.problems.append((kind, field, message, fix))

    def note(self, message: str) -> None:
        if message not in self.notes:
            self.notes.append(message)

    def exit_code(self) -> int:
        for kind in _EXIT_ORDER:
            if any(problem[0] == kind for problem in self.problems):
                return _EXIT_FOR[kind]
        return EXIT_OK

    def extended(self, other: "Report") -> None:
        for problem in other.problems:
            self.problem(*problem)
        for note in other.notes:
            self.note(note)

    def render(self) -> list[str]:
        lines = []
        for kind, field, message, fix in self.problems:
            lines.append(f"{kind}: {field}: {message}")
            lines.append(f"  fix: {fix}")
        for note in self.notes:
            lines.append(f"note: {note}")
        return lines


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def objective_hash(text: str) -> str:
    """The hash the host compares: `sha256(JSON.stringify(text))`.

    `ensure_ascii=False` and compact separators are what make this equal to JavaScript's escaping;
    the same rule lives in `swarm/start_grant.py:objective_hash` (mint side) and in
    `start-grant-policy.objectiveHashOf` (host side). A grant whose `objectiveHash` disagrees with
    its `objectiveText` is refused on read, so this check is reachability, not policy.
    """
    encoded = json.dumps(text, ensure_ascii=False, separators=(",", ":"))
    return sha256_bytes(encoded.encode("utf-8"))


def is_absolute(value: object) -> bool:
    return isinstance(value, str) and bool(
        value.startswith("/") or WINDOWS_ABSOLUTE.match(value)
    )


def placeholder_hits(raw: str) -> list[tuple[int, str, str]]:
    """(1-based line, matched text, description) for every placeholder the raw text contains."""
    hits: list[tuple[int, str, str]] = []
    for pattern, description in _PLACEHOLDER_PATTERNS:
        for match in pattern.finditer(raw):
            line = raw.count("\n", 0, match.start()) + 1
            hits.append((line, match.group(0).strip(), description))
    return sorted(set(hits))


def git(directory: Path, *args: str) -> str:
    try:
        completed = subprocess.run(
            ["git", "-C", str(directory), *args],
            capture_output=True, text=True, timeout=60,
        )
    except (OSError, subprocess.SubprocessError) as exc:  # git missing, or it did not answer
        raise GitError(str(exc)) from exc
    if completed.returncode != 0:
        detail = completed.stderr.strip() or completed.stdout.strip() or "no output"
        raise GitError(detail.splitlines()[0] if detail else "git failed")
    return completed.stdout.strip()


def derive_workspace_root(repo_path: str, workspace_dir: str) -> str:
    """The POSIX branch of `computeWorkspaceRoot(repoPath, {workspaceDir})`.

    `orca/src/main/ipc/worktree-logic.ts`: an absolute `workspaceDir` is normalized as-is, a
    repo-relative one resolves against the repo. The repo's `worktreeBasePath` and the WSL mirror
    live in the host store / probe, so this tool does not invent them: an operator whose host uses
    either passes `--workspace-root <repoId>=<dir>` explicitly.
    """
    if is_absolute(workspace_dir):
        return posixpath.normpath(workspace_dir)
    return posixpath.normpath(posixpath.join(repo_path, workspace_dir))


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_text(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _overlaps(one: str, other: str) -> bool:
    one = posixpath.normpath(one)
    other = posixpath.normpath(other)
    return one == other or one.startswith(other + "/") or other.startswith(one + "/")


def _check_path(report: Report, field: str, value: object, what: str, *,
                directory: bool = False, file: bool = False,
                must_exist: bool = True, writable: bool = False) -> bool:
    """Validate one path field; return True when the value is usable on this host."""
    if not _is_text(value):
        report.problem(STRUCTURE, field, f"{what} must be a non-empty path",
                       "give the absolute path this host uses; a blank value is not an omission")
        return False
    assert isinstance(value, str)
    if not is_absolute(value):
        report.problem(PATH, field, f"{what} {value!r} is not an absolute path on the execution host",
                       "use the absolute path the host sees; a relative path is resolved against "
                       "whatever directory the host happens to run in")
        return False
    if not value.startswith("/"):
        report.note(f"{field}: {value} is a Windows-style path; existence and permissions are not "
                    "checked from this host.")
        return True
    path = Path(value)
    if not path.exists():
        if must_exist:
            report.problem(PATH, field, f"{what} {value} does not exist on this host",
                           "create it, or point at the path the host actually has")
            return False
        report.note(f"{field}: {value} does not exist yet; the host creates the trial directory "
                    "under it when a confirmation runs `mkdir -p`.")
        return True
    if directory and not path.is_dir():
        report.problem(PATH, field, f"{what} {value} is not a directory",
                       "point at the directory, not a file")
        return False
    if file and not path.is_file():
        report.problem(PATH, field, f"{what} {value} is not a regular file",
                       "point at the file the host reads")
        return False
    if writable and not os.access(path, os.W_OK):
        report.problem(PATH, field, f"{what} {value} is not writable by this account",
                       "make it writable for the account that runs the host, or choose another root")
        return False
    return True


def _read_json(report: Report, field: str, path: Path, what: str) -> object | None:
    try:
        raw = path.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        report.problem(STRUCTURE, field,
                       f"{what} {path} is not UTF-8 text ({exc.reason} at byte {exc.start})",
                       "the host parses this file with JSON.parse; write it as UTF-8")
        return None
    except OSError as exc:
        report.problem(PATH, field, f"{what} {path} cannot be read: {exc.strerror or exc}",
                       "make the file readable by this account")
        return None
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        report.problem(STRUCTURE, field,
                       f"{what} {path} is not JSON ({exc.msg} at line {exc.lineno})",
                       "the host parses this file with JSON.parse; a jsonc comment makes it "
                       "unreadable, so remove it")
        return None


def _strict_keys(report: Report, field: str, value: dict, allowed: tuple[str, ...],
                 required: tuple[str, ...]) -> None:
    for key in value:
        if key not in allowed:
            report.problem(STRUCTURE, f"{field}.{key}",
                           "unknown field; the host schema is strict and refuses it",
                           f"remove it; the allowed fields are {', '.join(allowed)}")
    for key in required:
        if key not in value:
            report.problem(STRUCTURE, f"{field}.{key}", "required field is missing",
                           "add it; the host reports policy_invalid for a missing required field")


def _check_repo(report: Report, index: int, entry: object, workspace_dir: str | None,
                repo_dirs: dict[str, str] | None = None) -> None:
    field = f"repos[{index}]"
    if not isinstance(entry, dict):
        report.problem(STRUCTURE, field, "must be an object",
                       "write `{ \"repoId\": ..., \"scaffoldSha\": ... }`")
        return
    _strict_keys(report, field, entry, REPO_KEYS, ("repoId",))

    repo_id = entry.get("repoId")
    if not _is_text(repo_id):
        report.problem(STRUCTURE, f"{field}.repoId", "must be a non-empty string",
                       "use the host registry's repo id")
    elif len(repo_id) > 128:
        report.problem(STRUCTURE, f"{field}.repoId", "is longer than 128 characters",
                       "use the host registry's repo id")

    repo_path = entry.get("repoPath")
    repo_ok = False
    if "repoPath" in entry and repo_path is None:
        report.problem(STRUCTURE, f"{field}.repoPath",
                       "must be an absolute path, not null",
                       "omit repoPath to let the host derive it (#188), or write the path")
    elif repo_path is not None:
        repo_ok = _check_path(report, f"{field}.repoPath", repo_path, "repoPath", directory=True)
    # Generation knows which checkout it was pointed at even when the document omits repoPath
    # (#188), so reachability can still be answered here instead of waiting for a review.
    checkout = str(repo_path) if repo_ok and isinstance(repo_path, str) else (
        (repo_dirs or {}).get(str(repo_id)))

    workspace_root = entry.get("workspaceRoot")
    if "workspaceRoot" in entry and workspace_root is None:
        report.problem(STRUCTURE, f"{field}.workspaceRoot",
                       "must be an absolute path, not null",
                       "omit workspaceRoot to let the host derive it (#188), or write the path")
    elif workspace_root is not None:
        _check_path(report, f"{field}.workspaceRoot", workspace_root, "workspaceRoot",
                    directory=True, must_exist=False)
    elif repo_ok and isinstance(repo_path, str):
        report.note(f"{field}.workspaceRoot is omitted; the host derives it from its worktree "
                    "placement rules (#188) and records workspaceRootSource.")
    if repo_ok and repo_path is not None and workspace_dir:
        derived = derive_workspace_root(str(repo_path), workspace_dir)
        if isinstance(workspace_root, str) and posixpath.normpath(workspace_root) != derived:
            report.note(
                f"{field}.workspaceRoot is {workspace_root}, but computeWorkspaceRoot("
                f"{repo_path}, {workspace_dir!r}) gives {derived} on this host. The file value "
                "wins; the host reports the difference in resolution.notes.")

    if repo_ok and isinstance(repo_path, str):
        try:
            top = posixpath.normpath(git(Path(repo_path), "rev-parse", "--show-toplevel"))
        except GitError as exc:
            report.note(f"{field}.repoPath is not a git checkout this account can read "
                        f"({exc}); the host registry's value is authoritative.")
        else:
            if top != posixpath.normpath(repo_path):
                report.note(f"{field}.repoPath is {repo_path}, but git's top level there is {top}; "
                            "the host uses the file value and reports the difference.")

    has_legacy = "scaffoldSha" in entry
    has_candidates = "scaffolds" in entry
    if has_legacy and has_candidates:
        report.problem(STRUCTURE, f"{field}.scaffolds",
                       "scaffoldSha and scaffolds are both present; the two spellings name the "
                       "same approval and the host refuses to pick one",
                       "keep exactly one: scaffoldSha for a single candidate, scaffolds when a "
                       "draft may choose (policy_invalid otherwise)")
        return
    if not has_legacy and not has_candidates:
        report.problem(STRUCTURE, f"{field}.scaffolds",
                       "a repo must name either scaffoldSha (the legacy single candidate) or "
                       "scaffolds",
                       "write one of them, even as `\"scaffoldSha\": null`; compose does not "
                       "assume scaffoldSha = baseSha")
        return
    if has_candidates:
        _check_scaffolds(report, f"{field}.scaffolds", entry.get("scaffolds"), checkout)
        return

    scaffold = entry.get("scaffoldSha")
    if scaffold is None:
        report.note(f"{field}.scaffoldSha is null: a review reports scaffold_missing. null is not "
                    "baseSha and this tool will not copy the base commit into it.")
        return
    if not isinstance(scaffold, str) or not HEX40.match(scaffold):
        report.problem(STRUCTURE, f"{field}.scaffoldSha",
                       "must be a 40-character lowercase commit SHA or null",
                       "pass the commit the scaffold strategy was approved at, or null when there "
                       "is none")
        return
    _check_git_object(report, f"{field}.scaffoldSha", scaffold, checkout)


def _check_git_object(report: Report, field: str, sha: str, repo_path: object,
                      *, what: str = "commit") -> None:
    """Existence of a commit in the checkout the policy names; reachability is the host's call.

    The host additionally requires the object to be reachable from a ref (and checks a detached
    HEAD separately, m0-contracts §3). This check is the cheap half: an object that is absent here
    is `scaffold_unreachable` at review time, so pinning it only moves the failure.
    """
    if not isinstance(repo_path, str):
        return
    try:
        git(Path(repo_path), "cat-file", "-e", f"{sha}^{{commit}}")
    except GitError:
        report.problem(STRUCTURE, field,
                       f"{what} {sha} is not reachable in {repo_path}",
                       "pin a commit that exists in the host's checkout, or null; this tool does "
                       "not create a scaffold")


def _check_scaffolds(report: Report, field: str, candidates: object,
                     repo_path: str | None) -> None:
    """Issue #190: several prepared starting commits, exactly one of them the default."""
    if not isinstance(candidates, list) or not candidates:
        report.problem(STRUCTURE, field, "must be a non-empty array of prepared candidates",
                       "register at least one candidate, or use the legacy `scaffoldSha` spelling")
        return
    if len(candidates) > MAX_SCAFFOLDS:
        report.problem(STRUCTURE, field,
                       f"registers {len(candidates)} candidates; the host accepts at most "
                       f"{MAX_SCAFFOLDS}",
                       "register only the candidates a draft may choose")
    seen: list[str] = []
    defaults = 0
    for index, candidate in enumerate(candidates):
        item = f"{field}[{index}]"
        if not isinstance(candidate, dict):
            report.problem(STRUCTURE, item, "must be an object",
                           "write `{ \"scaffoldId\": ..., \"label\": ..., \"sha\": ... }`")
            continue
        _strict_keys(report, item, candidate, SCAFFOLD_KEYS, ("scaffoldId", "label", "sha"))
        scaffold_id = candidate.get("scaffoldId")
        if (not isinstance(scaffold_id, str) or not SAFE_ID.match(scaffold_id)
                or len(scaffold_id) > 128):
            report.problem(STRUCTURE, f"{item}.scaffoldId",
                           "must be a path-safe id (`A-Z a-z 0-9 . _ -`, at most 128 characters)",
                           "use the id the candidate was registered under; a draft names it")
        elif scaffold_id in seen:
            report.problem(STRUCTURE, f"{item}.scaffoldId",
                           f"{scaffold_id!r} appears more than once",
                           "a draft could not name the candidate unambiguously")
        else:
            seen.append(scaffold_id)

        label = candidate.get("label")
        if not _is_text(label) or len(str(label)) > 120:
            report.problem(STRUCTURE, f"{item}.label",
                           "must be a non-empty string of at most 120 characters",
                           "write what a reviewer should read in the picker")

        sha = candidate.get("sha")
        if not isinstance(sha, str) or not HEX40.match(sha):
            report.problem(STRUCTURE, f"{item}.sha",
                           "must be a 40-character lowercase commit SHA",
                           "pin the prepared commit; this tool checks reachability, not content")
        else:
            _check_git_object(report, f"{item}.sha", sha, repo_path)

        source_base = candidate.get("sourceBaseSha")
        if source_base is not None and (not isinstance(source_base, str)
                                        or not HEX40.match(source_base)):
            report.problem(STRUCTURE, f"{item}.sourceBaseSha",
                           "must be a 40-character lowercase commit SHA when present",
                           "record which base the candidate was cleaned from, or omit it")

        if "default" in candidate and not isinstance(candidate.get("default"), bool):
            report.problem(STRUCTURE, f"{item}.default", "must be a boolean when present",
                           "mark exactly one candidate `\"default\": true`")
        if candidate.get("default") is True:
            defaults += 1
    if defaults != 1:
        report.problem(STRUCTURE, field,
                       f"exactly one candidate must be marked default: true; this repo marks "
                       f"{defaults}",
                       "mark one candidate default so a draft that names none has one answer; this "
                       "tool does not choose for you")
    else:
        report.note(f"{field} registers {len(candidates)} prepared candidate(s), exactly one "
                    "default. A draft picks by scaffoldId (an unknown id is scaffold_unknown); "
                    "this tool only checks format and reachability and prepares no candidate.")


def _check_runtime(report: Report, field: str, runtime: object) -> None:
    if not isinstance(runtime, dict):
        report.problem(STRUCTURE, field, "must be an object",
                       "write `{ \"cli\": ..., \"agent\": ..., \"model\": ... }`")
        return
    _strict_keys(report, field, runtime, RUNTIME_KEYS, ("cli", "agent", "model"))
    cli = runtime.get("cli")
    if not _is_text(cli):
        report.problem(STRUCTURE, f"{field}.cli", "must be a non-empty string",
                       "pin the CLI the Worker starts with")
    agent = runtime.get("agent")
    if not isinstance(agent, str) or not AGENT_ID.match(agent):
        report.problem(STRUCTURE, f"{field}.agent",
                       "must be a pinned Orca agent id such as `trae`",
                       "no default agent is assumed; name the one the deployment approves")
    model = runtime.get("model")
    if not isinstance(model, str) or not MODEL_ID.match(model):
        report.problem(STRUCTURE, f"{field}.model",
                       "must be a pinned provider model id",
                       "no default model is assumed: a default model is default drift")
    if runtime.get("backendVariant") is not None:
        if runtime.get("backendVariant") not in ("max", "standard"):
            report.problem(STRUCTURE, f"{field}.backendVariant",
                           "must be `max`, `standard`, or absent",
                           "drop it unless the agent reads that switch")
        elif agent != "trae":
            report.problem(STRUCTURE, f"{field}.backendVariant",
                           "is Trae's Max/standard switch and is refused for other agents",
                           "remove backendVariant for this agent")
    if runtime.get("effort") is not None and agent == "pi":
        report.problem(STRUCTURE, f"{field}.effort",
                       "is not applicable to Pi; its thinking ladder is not a Trae effort",
                       "remove effort for a pi Worker")


def _check_preset(report: Report, index: int, preset: object,
                  evaluator_configs: dict[str, str] | None = None) -> None:
    field = f"presets[{index}]"
    if not isinstance(preset, dict):
        report.problem(STRUCTURE, field, "must be an object", "pass one preset per file or an array")
        return
    _strict_keys(report, field, preset, PRESET_KEYS, PRESET_KEYS)

    preset_id = preset.get("presetId")
    if not isinstance(preset_id, str) or not SAFE_ID.match(preset_id) or len(preset_id) > 128:
        report.problem(STRUCTURE, f"{field}.presetId",
                       "must be a path-safe id (`A-Z a-z 0-9 . _ -`, at most 128 characters)",
                       "a draft names this preset, so it has to be a stable identifier")
    label = preset.get("label")
    if not _is_text(label):
        report.problem(STRUCTURE, f"{field}.label", "must be a non-empty string",
                       "give the composer something selectable and readable")
    elif len(str(label)) > 120:
        report.problem(STRUCTURE, f"{field}.label",
                       "is longer than 120 characters", "shorten it for the picker")

    _check_runtime(report, f"{field}.runtime", preset.get("runtime"))

    peers = preset.get("peers")
    if not isinstance(peers, dict):
        report.problem(STRUCTURE, f"{field}.peers", "must be an object",
                       "write `{ \"max\": ..., \"suggested\": ... }`")
    else:
        _strict_keys(report, f"{field}.peers", peers, ("max", "suggested"), ("max", "suggested"))
        maximum, suggested = peers.get("max"), peers.get("suggested")
        if not _is_int(maximum) or not _is_int(suggested):
            report.problem(STRUCTURE, f"{field}.peers", "max and suggested must be integers",
                           "write the peer counts the preset offers")
        elif suggested > maximum:
            report.problem(STRUCTURE, f"{field}.peers.suggested",
                           f"suggested {suggested} exceeds max {maximum}",
                           "lower suggested to at most max")

    duration = preset.get("durationMinutes")
    if not isinstance(duration, dict):
        report.problem(STRUCTURE, f"{field}.durationMinutes", "must be an object",
                       "write `{ \"suggested\": ..., \"max\": ... }`")
    else:
        _strict_keys(report, f"{field}.durationMinutes", duration, ("suggested", "max"),
                     ("suggested", "max"))
        maximum, suggested = duration.get("max"), duration.get("suggested")
        if not _is_int(maximum) or not _is_int(suggested):
            report.problem(STRUCTURE, f"{field}.durationMinutes",
                           "suggested and max must be integers",
                           "write the minutes the preset offers")
        elif suggested > maximum:
            report.problem(STRUCTURE, f"{field}.durationMinutes.suggested",
                           f"suggested {suggested} exceeds max {maximum}",
                           "lower suggested to at most max")

    if not isinstance(preset.get("boardSuggested"), bool):
        report.problem(STRUCTURE, f"{field}.boardSuggested", "must be a boolean",
                       "write true or false; it is a suggestion, not a launch decision")

    limits = preset.get("limits")
    if not isinstance(limits, dict):
        report.problem(STRUCTURE, f"{field}.limits", "must be an object",
                       "write the five limit values the plan will use")
    else:
        for key in ("controllerLimit", "launchSkewMs", "startupTimeoutMs", "stopGraceMs",
                    "evaluatorDrainMs"):
            if not _is_int(limits.get(key)):
                report.problem(STRUCTURE, f"{field}.limits.{key}", "must be an integer",
                               "write the value the deployment approves")

    budget = preset.get("budget")
    if not isinstance(budget, dict):
        report.problem(STRUCTURE, f"{field}.budget", "must be an object",
                       "write `{ \"maxSubmissions\": ..., \"maxCostUnits\": ... }`")
    else:
        if not _is_int(budget.get("maxSubmissions")):
            report.problem(STRUCTURE, f"{field}.budget.maxSubmissions", "must be an integer",
                           "give the preset a submission cap")
        if budget.get("maxCostUnits") is not None and not _is_int(budget.get("maxCostUnits")):
            report.problem(STRUCTURE, f"{field}.budget.maxCostUnits",
                           "must be an integer or null", "write null when there is no cost cap")

    evaluator = preset.get("evaluator")
    if evaluator is not None:
        if not isinstance(evaluator, dict):
            report.problem(STRUCTURE, f"{field}.evaluator", "must be an object or null",
                           "write null when the preset names no evaluator")
        else:
            _strict_keys(report, f"{field}.evaluator", evaluator,
                         ("adapter", "version", "configSha256"),
                         ("adapter", "version", "configSha256"))
            if not _is_text(evaluator.get("adapter")):
                report.problem(STRUCTURE, f"{field}.evaluator.adapter", "must be a non-empty string",
                               "name the evaluator adapter")
            if not _is_int(evaluator.get("version")):
                report.problem(STRUCTURE, f"{field}.evaluator.version", "must be an integer",
                               "write the adapter version")
            digest = evaluator.get("configSha256")
            if not isinstance(digest, str) or not HEX64.match(digest):
                report.problem(STRUCTURE, f"{field}.evaluator.configSha256",
                               "must be a 64-character lowercase sha256",
                               "hash the evaluator config file by bytes; do not write a placeholder")
            else:
                _check_evaluator_config(report, f"{field}.evaluator.configSha256",
                                        preset.get("presetId"), digest,
                                        evaluator_configs)

    selection = preset.get("selection")
    if not isinstance(selection, dict):
        report.problem(STRUCTURE, f"{field}.selection", "must be an object",
                       "write `{ \"direction\": ..., \"tieBreak\": [...] }`")
    else:
        _strict_keys(report, f"{field}.selection", selection, ("direction", "tieBreak"),
                     ("direction", "tieBreak"))
        if selection.get("direction") not in ("minimize", "maximize"):
            report.problem(STRUCTURE, f"{field}.selection.direction",
                           "must be `minimize` or `maximize`", "write the direction the task means")
        if (not isinstance(selection.get("tieBreak"), list)
                or selection.get("tieBreak") != ["earliestAccepted", "candidateSha256"]):
            report.problem(STRUCTURE, f"{field}.selection.tieBreak",
                           "must be exactly [\"earliestAccepted\", \"candidateSha256\"]",
                           "the evaluator's tie-break order is fixed in the contract")


def _check_grant_record(report: Report, field: str, record: object, grant_id: str | None,
                        path: Path) -> None:
    if not isinstance(record, dict):
        report.problem(STRUCTURE, field, "is not a JSON object",
                       "pin the record the host minted, not a hand-written file")
        return
    if record.get("kind") != "start_grant":
        report.problem(STRUCTURE, f"{field}.kind",
                       f"is {record.get('kind')!r}, not \"start_grant\"",
                       "pin a start grant record; compose matches these and never mints")
    record_id = record.get("grantId")
    if not isinstance(record_id, str) or not UUID.match(record_id):
        report.problem(STRUCTURE, f"{field}.grantId", "is not a UUID",
                       "use the grant id the host minted")
    elif grant_id is not None and record_id != grant_id:
        report.problem(STRUCTURE, f"{field}.grantId",
                       f"is {record_id}, but approvedGrants[].grantId is {grant_id}",
                       "pin the record under its own grant id, or fix the id")
    if record.get("executionAuthorized") is not False:
        report.problem(STRUCTURE, f"{field}.executionAuthorized",
                       "must be false: a grant is not an execution authorization",
                       "pin the host's record unchanged")
    objective_text = record.get("objectiveText")
    objective = record.get("objectiveHash")
    if not isinstance(objective, str) or not HEX64.match(objective):
        report.problem(STRUCTURE, f"{field}.objectiveHash",
                       "must be a 64-character lowercase sha256",
                       "pin the host's record unchanged")
    elif not _is_text(objective_text):
        report.problem(STRUCTURE, f"{field}.objectiveText", "must be a non-empty string",
                       "pin the host's record unchanged")
    elif objective_hash(str(objective_text)) != objective:
        report.problem(STRUCTURE, f"{field}.objectiveHash",
                       "is not sha256(JSON.stringify(objectiveText))",
                       "pin the record as minted; a hand-edited objective is an invalid record")

    deadline = record.get("deadline")
    if not isinstance(deadline, str):
        report.problem(STRUCTURE, f"{field}.deadline", "must be an ISO-8601 instant",
                       "pin the host's record unchanged")
    else:
        try:
            parsed = datetime.fromisoformat(deadline.replace("Z", "+00:00"))
        except ValueError:
            report.problem(STRUCTURE, f"{field}.deadline",
                           f"{deadline!r} is not an ISO-8601 instant",
                           "pin the host's record unchanged")
        else:
            if parsed.tzinfo is None:
                report.problem(STRUCTURE, f"{field}.deadline", "has no UTC offset",
                               "write an absolute instant with an offset")
            elif parsed <= datetime.now(timezone.utc):
                report.note(f"{field}.deadline {deadline} has passed: a review reports "
                            "grant_expired, and this tool will not extend it.")

    repos = record.get("repos")
    if isinstance(repos, list):
        scopes = [entry.get("repoId") for entry in repos if isinstance(entry, dict)]
        report.note(f"approvedGrants record {path.name} covers repos: "
                    f"{', '.join(str(scope) for scope in scopes) or '(none listed)'}. The host "
                    "matches the grant's repo scope; this tool does not widen it.")


def _check_scheduler(report: Report, index: int, entry: object) -> bool:
    """Validate one pin; return True when the file declares `peerTrialScheduler`."""
    field = f"schedulerPolicies[{index}]"
    if not isinstance(entry, dict):
        report.problem(STRUCTURE, field, "must be an object",
                       "write `{ \"path\": ..., \"sha256\": ... }`")
        return False
    _strict_keys(report, field, entry, REF_KEYS, REF_KEYS)
    path_value = entry.get("path")
    if not _check_path(report, f"{field}.path", path_value, "scheduler policy path", file=True):
        return False
    assert isinstance(path_value, str)
    pinned = entry.get("sha256")
    if not isinstance(pinned, str) or not HEX64.match(pinned):
        report.problem(STRUCTURE, f"{field}.sha256",
                       "must be a 64-character lowercase sha256",
                       "hash the scheduler policy file by bytes (`--scheduler-policy` does this)")
        return False
    path = Path(path_value)
    try:
        actual = sha256_file(path)
    except OSError as exc:
        report.problem(PATH, f"{field}.path", f"cannot read {path}: {exc.strerror or exc}",
                       "make it readable by this account")
        return False
    if actual != pinned:
        report.problem(STRUCTURE, f"{field}.sha256",
                       f"pins {pinned}, but {path} now hashes to {actual}",
                       "review the changed scheduler policy, then pin the new digest; compose "
                       "refuses a document that changed after approval")
        return False

    document = _read_json(report, f"{field}.path", path, "scheduler policy")
    if not isinstance(document, dict) or "peerTrialScheduler" not in document:
        return False
    scheduler = document.get("peerTrialScheduler")
    if not isinstance(scheduler, dict):
        report.problem(STRUCTURE, f"{field}.peerTrialScheduler", "must be an object",
                       "write the scheduler block the bridge reads")
        return True
    input_schema = scheduler.get("inputSchema", 1)
    if input_schema != 2:
        report.problem(
            STRUCTURE, f"{field}.peerTrialScheduler.inputSchema",
            f"is {input_schema}; the task-level entry requires 2 "
            "(the host reports scheduler_handoff_unsupported)",
            "pin a scheduler policy that writes launch-manifest.v2.json and accepts "
            "--archive-root; compose never falls back to an environment variable")
    if not _is_text(scheduler.get("command")):
        report.problem(STRUCTURE, f"{field}.peerTrialScheduler.command",
                       "must be a non-empty absolute path",
                       "name the scheduler command the host will start")
    if not isinstance(scheduler.get("args"), list):
        report.problem(STRUCTURE, f"{field}.peerTrialScheduler.args", "must be a list",
                       "write [] when the command takes no argument")
    return True


def _check_evaluator_config(report: Report, field: str, preset_id: object, pinned: str,
                            evaluator_configs: dict[str, str] | None) -> None:
    """Recompute the preset's `configSha256` when the deployer names the config file.

    Without a file there is nothing to hash, and guessing is exactly the wrong move: a wrong digest
    here is `policy_invalid` on a field path with no hint that it was hand-written.
    """
    path_text = (evaluator_configs or {}).get(str(preset_id)) if preset_id is not None else None
    if not path_text:
        report.note(f"{field} is not recomputed: pass --evaluator-config <presetId>=<file> to check "
                    "it against the config bytes instead of trusting the value in the preset file.")
        return
    path = Path(path_text)
    if not path.is_file():
        report.problem(PATH, field, f"evaluator config {path} is not a file",
                       "pass the config file the evaluator adapter reads")
        return
    actual = sha256_file(path)
    if actual != pinned:
        report.problem(STRUCTURE, field,
                       f"pins {pinned}, but {path} hashes to {actual}",
                       "recompute it with --evaluator-config so the digest is computed from the "
                       "bytes, not typed by hand")


def validate_policy(document: object, *, workspace_dir: str | None = None,
                    repo_dirs: dict[str, str] | None = None,
                    evaluator_configs: dict[str, str] | None = None) -> Report:
    """Structure, hash and path checks plus the notes the host would compute."""
    report = Report()
    if not isinstance(document, dict):
        report.problem(STRUCTURE, "policy", "must be a JSON object",
                       "start from the skeleton in docs/design/peer-task-launch/m0-contracts.md §3 "
                       "or let this tool generate it")
        return report

    for key in document:
        if key not in TOP_LEVEL_KEYS:
            report.problem(STRUCTURE, key, "unknown top-level field; the host schema is strict",
                           f"remove it; the allowed fields are {', '.join(TOP_LEVEL_KEYS)}")
    for key in TOP_LEVEL_KEYS:
        if key not in document:
            report.problem(STRUCTURE, key, "required field is missing",
                           "add it; the host reports policy_invalid for a missing required field")

    # Presence is checked above; these values are required and non-null in the host schema, so a
    # present `null` must fail rather than read as "omitted" (a review would return policy_invalid).
    version = document.get("schemaVersion")
    if "schemaVersion" in document and version != SCHEMA_VERSION:
        report.problem(STRUCTURE, "schemaVersion",
                       f"is {version!r}; this tool and the host understand {SCHEMA_VERSION}",
                       "write 1; an unknown policy version is refused, never partly understood")

    policy_id = document.get("policyId")
    if "policyId" in document:
        if not _is_text(policy_id):
            report.problem(STRUCTURE, "policyId", "must be a non-empty string",
                           "give this deployment a stable id")
        elif len(str(policy_id)) > 120:
            report.problem(STRUCTURE, "policyId", "is longer than 120 characters",
                           "give this deployment a shorter id")

    archive_root = document.get("archiveRoot")
    if "archiveRoot" in document:
        _check_path(report, "archiveRoot", archive_root, "archiveRoot",
                    directory=True, writable=True)
        report.note("archiveRoot persistence (archive_not_persistent) is judged by the host; this "
                    "tool only checks that it exists and is writable.")

    schedulers = document.get("schedulerPolicies")
    declaring = 0
    if "schedulerPolicies" in document and not isinstance(schedulers, list):
        report.problem(STRUCTURE, "schedulerPolicies", "must be an array",
                       "write a JSON array of pinned scheduler references")
    elif isinstance(schedulers, list):
        if not schedulers:
            report.problem(STRUCTURE, "schedulerPolicies", "must pin at least one scheduler policy",
                           "pass --scheduler-policy; compose refuses a host without one")
        elif len(schedulers) > MAX_SCHEDULERS:
            report.problem(STRUCTURE, "schedulerPolicies",
                           f"pins {len(schedulers)} documents; the host accepts at most "
                           f"{MAX_SCHEDULERS}",
                           "pin only the scheduler this host uses")
        for index, entry in enumerate(schedulers):
            declaring += 1 if _check_scheduler(report, index, entry) else 0
        if schedulers and declaring == 0:
            report.problem(STRUCTURE, "schedulerPolicies",
                           "no pinned document declares peerTrialScheduler",
                           "pin the scheduler policy the host actually runs; compose refuses to "
                           "launch unsupervised")
        elif declaring > 1:
            report.problem(STRUCTURE, "schedulerPolicies",
                           f"{declaring} pinned documents declare peerTrialScheduler",
                           "pin exactly one; one launch has one execution host")

    repos = document.get("repos")
    if "repos" in document and not isinstance(repos, list):
        report.problem(STRUCTURE, "repos", "must be an array",
                       "write a JSON array of approved repos")
    elif isinstance(repos, list):
        if not repos and document.get("policyId") != "orca-local-peer":
            report.problem(STRUCTURE, "repos", "must approve at least one repo",
                           "pass --repo; presence in repos[] is the whitelist")
        elif len(repos) > MAX_REPOS:
            report.problem(STRUCTURE, "repos",
                           f"approves {len(repos)} repos; the host accepts at most {MAX_REPOS}",
                           "approve only the repos this deployment launches in")
        seen: list[str] = []
        omitted_paths = True
        for index, entry in enumerate(repos):
            _check_repo(report, index, entry, workspace_dir, repo_dirs)
            if isinstance(entry, dict):
                if entry.get("repoPath") is not None or entry.get("workspaceRoot") is not None:
                    omitted_paths = False
                repo_id = entry.get("repoId")
                if isinstance(repo_id, str):
                    if repo_id in seen:
                        report.problem(STRUCTURE, f"repos[{index}].repoId",
                                       f"{repo_id!r} is listed twice",
                                       "approve each repo once")
                    seen.append(repo_id)
        if omitted_paths and repos:
            report.note("repos[] omit repoPath and workspaceRoot: the host derives both from its "
                        "repo registry (#188). If the registry cannot answer, a review reports "
                        "repo_registry_unavailable instead of guessing a path.")
        elif not omitted_paths:
            report.note("repos[] pin paths: the file value wins, and the host reports any "
                        "difference from its registry in resolution.notes.")

        if isinstance(archive_root, str) and archive_root.startswith("/"):
            for index, entry in enumerate(repos):
                if not isinstance(entry, dict):
                    continue
                root = entry.get("workspaceRoot")
                if root is None and isinstance(entry.get("repoPath"), str) and workspace_dir:
                    root = derive_workspace_root(entry["repoPath"], workspace_dir)
                if isinstance(root, str) and root.startswith("/") and _overlaps(archive_root, root):
                    report.problem(PATH, "archiveRoot",
                                   f"{archive_root} equals, contains, or is contained by "
                                   f"repos[{index}].workspaceRoot ({root})",
                                   "choose an archive root outside the workspace root; the host "
                                   "reports archive_overlaps_working_dir")

    presets = document.get("presets")
    if "presets" in document and not isinstance(presets, list):
        report.problem(STRUCTURE, "presets", "must be an array",
                       "write a JSON array of presets, or [] when there are none")
    elif isinstance(presets, list):
        if len(presets) > MAX_PRESETS:
            report.problem(STRUCTURE, "presets",
                           f"declares {len(presets)} presets; the host accepts at most "
                           f"{MAX_PRESETS}", "keep the presets a deployment actually offers")
        seen_presets: list[str] = []
        for index, preset in enumerate(presets):
            _check_preset(report, index, preset, evaluator_configs)
            if isinstance(preset, dict):
                preset_id = preset.get("presetId")
                if isinstance(preset_id, str):
                    if preset_id in seen_presets:
                        report.problem(STRUCTURE, f"presets[{index}].presetId",
                                       f"{preset_id!r} appears more than once",
                                       "a draft names one preset; give each a distinct id")
                    seen_presets.append(preset_id)
        if not presets:
            report.note("presets is empty: the composer form has no selectable option and a review "
                        "reports preset_unknown. Pass --preset to pin one.")

    grants = document.get("approvedGrants")
    if "approvedGrants" in document and not isinstance(grants, list):
        report.problem(STRUCTURE, "approvedGrants", "must be an array",
                       "write a JSON array of pinned grant records, or [] when there are none")
    elif isinstance(grants, list):
        if len(grants) > MAX_GRANTS:
            report.problem(STRUCTURE, "approvedGrants",
                           f"pins {len(grants)} grants; the host accepts at most {MAX_GRANTS}",
                           "pin only the records this deployment approved")
        seen_grants: list[str] = []
        for index, entry in enumerate(grants):
            field = f"approvedGrants[{index}]"
            if not isinstance(entry, dict):
                report.problem(STRUCTURE, field, "must be an object",
                               "write `{ \"grantId\": ..., \"record\": { ... } }`")
                continue
            _strict_keys(report, field, entry, ("grantId", "record"), ("grantId", "record"))
            grant_id = entry.get("grantId")
            if not isinstance(grant_id, str) or not UUID.match(grant_id):
                report.problem(STRUCTURE, f"{field}.grantId", "must be a UUID",
                               "use the id the host minted")
            elif grant_id in seen_grants:
                report.problem(STRUCTURE, f"{field}.grantId", f"{grant_id} is listed twice",
                               "pin each record once")
            else:
                seen_grants.append(grant_id)
            record = entry.get("record")
            if not isinstance(record, dict):
                report.problem(STRUCTURE, f"{field}.record", "must be an object",
                               "write `{ \"path\": ..., \"sha256\": ... }`")
                continue
            _strict_keys(report, f"{field}.record", record, REF_KEYS, REF_KEYS)
            if not _check_path(report, f"{field}.record.path", record.get("path"),
                               "grant record path", file=True):
                continue
            record_path = Path(str(record["path"]))
            pinned = record.get("sha256")
            if not isinstance(pinned, str) or not HEX64.match(pinned):
                report.problem(STRUCTURE, f"{field}.record.sha256",
                               "must be a 64-character lowercase sha256",
                               "hash the grant record by bytes; `--grant` does this without "
                               "minting anything")
                continue
            try:
                actual = sha256_file(record_path)
            except OSError as exc:
                report.problem(PATH, f"{field}.record.path",
                               f"cannot read {record_path}: {exc.strerror or exc}",
                               "make it readable by this account")
                continue
            if actual != pinned:
                report.problem(STRUCTURE, f"{field}.record.sha256",
                               f"pins {pinned}, but {record_path} now hashes to {actual}",
                               "re-approve the record and pin its current digest; never edit a "
                               "minted record")
                continue
            document_record = _read_json(report, f"{field}.record.path", record_path,
                                         "grant record")
            if document_record is not None:
                _check_grant_record(report, f"{field}.record", document_record,
                                    grant_id if isinstance(grant_id, str) else None, record_path)
        if not grants:
            report.note("approvedGrants is empty: a review reports grant_missing for every task "
                        "until an approved record is pinned. This tool never mints one.")
        else:
            report.note("approvedGrants pin existing records by content; compose matches them "
                        "and this tool never mints, edits or widens one.")

    return report


def check_policy_file(path: Path, *, workspace_dir: str | None = None,
                      evaluator_configs: dict[str, str] | None = None) -> Report:
    """Read-only check of one file, in the order a human should repair it."""
    report = Report()
    try:
        raw = path.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        report.problem(STRUCTURE, "policy",
                       f"{path} is not UTF-8 text ({exc.reason} at byte {exc.start})",
                       "the host parses the file with JSON.parse; write it as UTF-8")
        return report
    except OSError as exc:
        report.problem(PATH, "policy", f"{path} cannot be read: {exc.strerror or exc}",
                       "pass the path of the policy document on this host")
        return report

    hits = placeholder_hits(raw)
    for line, token, description in hits:
        report.problem(PLACEHOLDER, f"line {line}", f"{description}: {token}",
                       "replace it with the value this host actually has; a placeholder cannot be "
                       "resolved at review time")

    try:
        document = json.loads(raw)
    except json.JSONDecodeError as exc:
        if not hits:
            report.problem(STRUCTURE, "policy",
                           f"{path} is not JSON ({exc.msg} at line {exc.lineno}, column "
                           f"{exc.colno})",
                           "the host parses the file with JSON.parse; remove comments and the "
                           "`\"...\" | null` type syntax the design skeleton uses")
        return report

    report.extended(validate_policy(document, workspace_dir=workspace_dir,
                                    evaluator_configs=evaluator_configs))
    report.note("checks above are structure, hashes and local paths; the host's "
                "orchestration.peerComposeOptions gaps[] remains the authority.")
    return report


class UsageError(Exception):
    pass


def _parse_pairs(report: Report, values: list[str] | None, field: str, what: str) -> dict[str, str]:
    parsed: dict[str, str] = {}
    for value in values or []:
        key, separator, rest = value.partition("=")
        if not separator or not key or not rest:
            report.problem(STRUCTURE, field, f"expected <repoId>=<{what}>, got {value!r}",
                           "write the repo id, an `=`, then the value")
            continue
        if key in parsed:
            report.problem(STRUCTURE, field, f"{key!r} is given twice",
                           "give each repo one value")
            continue
        parsed[key] = rest
    return parsed


def _resolve_input(value: str) -> str:
    return posixpath.normpath(str(Path(value).expanduser().resolve()))


def _load_presets(report: Report, paths: list[str]) -> list[object]:
    presets: list[object] = []
    for path_text in paths:
        path = Path(path_text)
        document = _read_json(report, "presets", path, "preset file")
        if document is None:
            continue
        if isinstance(document, list):
            presets.extend(document)
        else:
            presets.append(document)
    return presets


def _load_scaffold_candidates(report: Report, field: str, path_text: str) -> list[object] | None:
    """Copy a registered candidate list; never produce one.

    A candidate is a *prepared* commit, so a file is the only honest source: scanning `git log`
    would offer the commits that still carry the scorer or hidden data (issue #190).
    """
    path = Path(path_text)
    document = _read_json(report, field, path, "scaffold candidate file")
    if document is None:
        return None
    if isinstance(document, dict) and "scaffolds" in document:
        document = document["scaffolds"]
    if not isinstance(document, list):
        report.problem(STRUCTURE, field,
                       f"{path} must contain an array of scaffold objects, or an object with a "
                       "`scaffolds` array",
                       "copy the registered candidate list as data; this tool prepares none")
        return None
    return document


def _apply_evaluator_configs(report: Report, presets: list,
                             values: list[str]) -> dict[str, str]:
    """Replace a preset's hand-written `configSha256` with the digest of the config bytes.

    The digest is one of the three values that were only computable by reading source (issue #187),
    so recomputing it — and saying so when the file said something else — is the point. A preset
    that names no evaluator has no config to hash, and that is an error rather than a silent skip.
    """
    mapping = _parse_pairs(report, values, "evaluatorConfig", "config file")
    resolved: dict[str, str] = {}
    for preset_id, path_text in mapping.items():
        matches = [preset for preset in presets
                   if isinstance(preset, dict) and preset.get("presetId") == preset_id]
        if not matches:
            report.problem(STRUCTURE, "presets",
                           f"--evaluator-config names unknown preset {preset_id!r}",
                           "pass --preset <file> for it, or drop the evaluator config")
            continue
        preset = matches[0]
        evaluator = preset.get("evaluator")
        if not isinstance(evaluator, dict):
            report.problem(STRUCTURE, f"presets[{preset_id}].evaluator",
                           "is null, so there is no evaluator config to hash",
                           "pin a preset with an evaluator, or drop --evaluator-config")
            continue
        path = Path(path_text)
        if not path.is_file():
            report.problem(PATH, f"presets[{preset_id}].evaluator.configSha256",
                           f"evaluator config {path_text} is not a file",
                           "pass the config file the evaluator adapter reads")
            continue
        digest = sha256_file(path)
        previous = evaluator.get("configSha256")
        if previous != digest:
            report.note(f"presets[{preset_id}].evaluator.configSha256 was {previous!r}; replaced "
                        f"with the digest of {path} ({digest}).")
        evaluator["configSha256"] = digest
        resolved[preset_id] = str(path)
    return resolved


def build_document(args: argparse.Namespace, report: Report) -> tuple[dict, dict[str, str],
                                                                      dict[str, str]]:
    """Build the document from explicit inputs. Nothing is filled in by default.

    Also returns the checkout each repo id was generated from, because the document may omit
    `repoPath` (#188) while a scaffold's reachability still has an answer on this host.
    """
    document: dict = {
        "schemaVersion": SCHEMA_VERSION,
        "policyId": args.policy_id,
        "archiveRoot": _resolve_input(args.archive_root),
    }

    schedulers = []
    for path_text in args.scheduler_policy:
        path = Path(path_text)
        if not path.is_file():
            report.problem(PATH, "schedulerPolicies", f"{path_text} is not a file",
                           "pass the scheduler policy the host will pin, or create it first")
            continue
        schedulers.append({"path": _resolve_input(str(path)), "sha256": sha256_file(path)})
    document["schedulerPolicies"] = schedulers

    scaffolds = _parse_pairs(report, args.scaffold, "scaffoldSha", "sha|null")
    scaffold_files = _parse_pairs(report, args.scaffolds, "scaffolds", "candidate file")
    workspace_roots = _parse_pairs(report, args.workspace_root, "workspaceRoot", "absolute dir")
    repos_arg = _parse_pairs(report, args.repo, "repoPath", "path inside the checkout")
    for repo_id in scaffolds:
        if repo_id not in repos_arg:
            report.problem(STRUCTURE, "repos", f"--scaffold names unknown repo {repo_id!r}",
                           "add --repo <repoId>=<dir> for it, or drop the scaffold value")
    for repo_id in scaffold_files:
        if repo_id not in repos_arg:
            report.problem(STRUCTURE, "repos", f"--scaffolds names unknown repo {repo_id!r}",
                           "add --repo <repoId>=<dir> for it, or drop the candidate file")
        elif repo_id in scaffolds:
            report.problem(STRUCTURE, f"repos[{repo_id}].scaffolds",
                           "--scaffold and --scaffolds both name this repo",
                           "use one spelling: scaffoldSha for a single candidate, scaffolds when a "
                           "draft may choose (the host refuses both as policy_invalid)")
    for repo_id in workspace_roots:
        if repo_id not in repos_arg:
            report.problem(STRUCTURE, "repos", f"--workspace-root names unknown repo {repo_id!r}",
                           "add --repo <repoId>=<dir> for it, or drop the root")

    repos = []
    repo_dirs: dict[str, str] = {}
    for repo_id, directory_text in repos_arg.items():
        directory = Path(directory_text)
        if not directory.is_dir():
            report.problem(PATH, f"repos[{repo_id}].repoPath",
                           f"{directory_text} is not a directory",
                           "pass the checkout the host has registered")
            continue
        try:
            repo_path = posixpath.normpath(git(directory, "rev-parse", "--show-toplevel"))
        except GitError as exc:
            report.problem(PATH, f"repos[{repo_id}].repoPath",
                           f"{directory_text} has no git top level: {exc}",
                           "pass a directory inside the git checkout; repoPath is "
                           "`git rev-parse --show-toplevel`")
            continue
        repo_dirs[repo_id] = repo_path
        entry: dict = {"repoId": repo_id}
        if args.pin_paths:
            entry["repoPath"] = repo_path
            root = workspace_roots.get(repo_id)
            if root is None:
                if not args.workspace_dir:
                    report.problem(
                        STRUCTURE, f"repos[{repo_id}].workspaceRoot",
                        "cannot be derived: --pin-paths needs the host's workspaceDir",
                        "pass --workspace-dir <the host's workspaceDir> (absolute, or repo-relative) "
                        f"or --workspace-root {repo_id}=<absolute dir>; or drop --pin-paths and let "
                        "the host derive it (#188)")
                else:
                    root = derive_workspace_root(repo_path, args.workspace_dir)
            if root is not None:
                entry["workspaceRoot"] = root

        if repo_id in scaffold_files:
            candidates = _load_scaffold_candidates(report, f"repos[{repo_id}].scaffolds",
                                                   scaffold_files[repo_id])
            if candidates is None:
                continue
            entry["scaffolds"] = candidates
            repos.append(entry)
            continue

        scaffold = scaffolds.get(repo_id)
        if scaffold is None or scaffold == "null":
            entry["scaffoldSha"] = None
        elif not HEX40.match(scaffold):
            report.problem(STRUCTURE, f"repos[{repo_id}].scaffoldSha",
                           f"{scaffold!r} is not a 40-character lowercase commit SHA or null",
                           "pass the approved scaffold commit, or `null` when there is none")
            continue
        else:
            entry["scaffoldSha"] = scaffold
        repos.append(entry)
    document["repos"] = repos

    document["presets"] = _load_presets(report, args.preset or [])
    evaluator_configs = _apply_evaluator_configs(report, document["presets"],
                                                 args.evaluator_config or [])

    grants = []
    for value in args.grant or []:
        grant_id, separator, path_text = value.partition("=")
        if not separator or not UUID.match(grant_id) or not path_text:
            report.problem(STRUCTURE, "approvedGrants",
                           f"expected <grantId>=<record path>, got {value!r}",
                           "write the minted uuid, an `=`, then the record file")
            continue
        path = Path(path_text)
        if not path.is_file():
            report.problem(PATH, "approvedGrants", f"{path_text} is not a file",
                           "pass the record the host minted; this tool never creates one")
            continue
        grants.append({
            "grantId": grant_id,
            "record": {"path": _resolve_input(str(path)), "sha256": sha256_file(path)},
        })
    document["approvedGrants"] = grants
    return document, repo_dirs, evaluator_configs


def render_document(document: dict) -> str:
    return json.dumps(document, indent=2, ensure_ascii=False) + "\n"


def _fsync_directory(path: Path) -> None:
    """Make the rename durable without a global sync (blocking_io's pattern)."""
    try:
        descriptor = os.open(str(path), os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def write_document(path: Path, text: str, *, force: bool, report: Report) -> None:
    data = text.encode("utf-8")
    if path.exists():
        try:
            existing = path.read_bytes()
        except OSError as exc:
            report.problem(PATH, "output", f"{path} exists but cannot be read: {exc.strerror or exc}",
                           "fix the permissions or choose another --output")
            return
        if existing == data:
            report.note(f"{path} already has exactly this content; left untouched.")
            return
        if not force:
            report.problem(PATH, "output",
                           f"{path} exists with different content; refusing to replace it",
                           "review the change with --check, then re-run with --force")
            return
    if not path.parent.is_dir():
        report.problem(PATH, "output", f"{path.parent} is not a directory",
                       "create the directory first; this tool does not invent one")
        return
    # mkstemp creates 0600, which the host's account may not be able to read. Keep the mode of a
    # file being replaced, and use the ordinary read-everyone default for a new one.
    mode = (path.stat().st_mode & 0o777) if path.exists() else 0o644
    descriptor, temporary = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".",
                                             suffix=".tmp")
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fchmod(handle.fileno(), mode)
            os.fsync(handle.fileno())
        if force:
            os.replace(temporary, path)
        else:
            # Publish complete bytes without replacing a policy created by a concurrent installer.
            os.link(temporary, path)
            os.unlink(temporary)
    except FileExistsError:
        os.unlink(temporary)
        report.problem(PATH, "output", f"{path} appeared while writing; left untouched",
                       "re-run the check against the policy that now exists")
        return
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise
    _fsync_directory(path.parent)
    report.note(f"wrote {path} ({len(data)} bytes).")


def _usage(parser: argparse.ArgumentParser, message: str) -> int:
    parser.print_usage(sys.stderr)
    print(f"{parser.prog}: {message}", file=sys.stderr)
    return EXIT_USAGE


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="peer_compose_policy_init.py",
        description="Generate or check a peer-compose-host-v1 policy document.",
        epilog=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--policy-id", help="required in generation mode; the deployment's own id")
    parser.add_argument("--archive-root", help="required; persistent archive root on this host")
    parser.add_argument("--scheduler-policy", action="append", metavar="FILE",
                        help="pin a scheduler policy by path; its sha256 is computed")
    parser.add_argument("--repo", action="append", metavar="REPOID=DIR",
                        help="approve a repo; repoPath comes from git rev-parse --show-toplevel")
    parser.add_argument("--scaffold", action="append", metavar="REPOID=SHA|null",
                        help="legacy single scaffold commit per repo; default null (never baseSha)")
    parser.add_argument("--scaffolds", action="append", metavar="REPOID=FILE",
                        help="register several prepared candidates (#190) from a JSON array or an "
                             "object with a `scaffolds` array; copied, never produced")
    parser.add_argument("--workspace-dir", metavar="DIR",
                        help="the host's workspaceDir; with --pin-paths it derives workspaceRoot "
                             "(absolute, or repo-relative as computeWorkspaceRoot allows)")
    parser.add_argument("--workspace-root", action="append", metavar="REPOID=DIR",
                        help="explicit workspaceRoot for one repo (WSL mirror roots, worktreeBasePath)")
    parser.add_argument("--pin-paths", action="store_true",
                        help="write repos[].repoPath and workspaceRoot; default omits them (#188)")
    parser.add_argument("--preset", action="append", metavar="FILE",
                        help="JSON preset object or array; no preset means no selectable option")
    parser.add_argument("--evaluator-config", action="append", metavar="PRESETID=FILE",
                        help="recompute that preset's evaluator configSha256 from the file bytes; "
                             "also usable with --check")
    parser.add_argument("--grant", action="append", metavar="GRANTID=FILE",
                        help="pin an existing grant record; its sha256 is computed, never minted")
    parser.add_argument("--output", metavar="FILE", help="destination for --write")
    parser.add_argument("--write", action="store_true", help="write the document (default dry run)")
    parser.add_argument("--force", action="store_true",
                        help="allow --write to replace an existing different file")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--install", choices=("plan", "apply"), help=argparse.SUPPRESS)
    modes.add_argument("--check", metavar="POLICY",
                       help="read-only check of an existing document; exits 0/10/11/12")
    parser.add_argument("--enable-peer", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    if args.install:
        return _run_install(args)
    if args.check is not None:
        return _run_check(parser, args)

    if not args.policy_id:
        return _usage(parser, "generation needs --policy-id")
    if not args.archive_root:
        return _usage(parser, "generation needs --archive-root")
    if not args.scheduler_policy:
        return _usage(parser, "generation needs at least one --scheduler-policy")
    if not args.repo:
        return _usage(parser, "generation needs at least one --repo")
    if args.write and not args.output:
        return _usage(parser, "--write needs --output")
    if args.write and args.output == "-":
        return _usage(parser, "--output - is not a file; dry run prints to stdout")

    report = Report()
    _, text = _validated_document(args, report)

    destination = Path(args.output).expanduser().resolve() if args.output else None
    if report.problems:
        for line in report.render():
            print(line, file=sys.stderr)
        print(f"refusing to produce a policy: {len(report.problems)} problem(s); nothing was written.",
              file=sys.stderr)
        return report.exit_code()

    if args.write:
        write_document(destination, text, force=args.force, report=report)
    else:
        sys.stdout.write(text)
        sys.stdout.flush()
        where = f" and would write it to {destination}" if destination else ""
        report.note(f"dry run: the document above is stdout only{where}. Pass --write to persist it.")
    report.note(f"a deployment points the host at this document with: export {ENV_NAME}=… ; this "
                f"tool does not set {ENV_NAME} and does not deploy.")
    for line in report.render():
        print(line, file=sys.stderr)
    return report.exit_code()


def _validated_document(args: argparse.Namespace, report: Report) -> tuple[dict, str]:
    document, repo_dirs, evaluator_configs = build_document(args, report)
    text = render_document(document)
    for line, token, description in placeholder_hits(text):
        report.problem(PLACEHOLDER, f"generated line {line}", f"{description}: {token}",
                       "the value you passed is a placeholder; pass the real one")
    report.extended(validate_policy(document, workspace_dir=args.workspace_dir,
                                    repo_dirs=repo_dirs, evaluator_configs=evaluator_configs))
    return document, text


def _run_install(args: argparse.Namespace) -> int:
    configured = os.environ.get(ENV_NAME, "").strip()
    path = Path(configured).absolute() if configured else Path.home() / DEFAULT_POLICY_PATH
    print(f"  policy source: {ENV_NAME if configured else 'default'} ({path})")
    try:
        try:
            mode = path.stat().st_mode
        except FileNotFoundError as exc:
            # A dangling override symlink is an invalid existing path, not an install destination.
            if path.is_symlink():
                raise exc
            print(f"  policy missing: {path} ({exc.strerror})")
        else:
            if not stat.S_ISREG(mode):
                raise OSError("expected a regular file")
            report = Report()
            evaluator_configs = _parse_pairs(report, args.evaluator_config, "evaluatorConfig",
                                             "config file")
            report.extended(check_policy_file(path, workspace_dir=args.workspace_dir,
                                              evaluator_configs=evaluator_configs))
            for line in report.render():
                print(f"  {line}")
            if not report.problems:
                print("  policy validated and preserved")
            return report.exit_code() if args.enable_peer else EXIT_OK

        if not args.enable_peer:
            print("  Peer policy initialization is disabled (use --enable-peer to opt in)")
            return EXIT_OK

        required = {
            "--peer-policy-id": args.policy_id,
            "--peer-archive-root": args.archive_root,
            "--peer-scheduler-policy": args.scheduler_policy,
            "--peer-repo": args.repo,
            "--peer-scaffold or --peer-scaffolds": args.scaffold or args.scaffolds,
            "--peer-preset": args.preset,
        }
        missing = [flag for flag, value in required.items() if not value]
        if missing:
            print(f"  missing Peer policy inputs: {', '.join(missing)}", file=sys.stderr)
            return EXIT_USAGE

        report = Report()
        document, text = _validated_document(args, report)
        for repo in document["repos"]:
            if not (repo.get("scaffoldSha") or repo.get("scaffolds")):
                report.problem(STRUCTURE, f"repos[{repo['repoId']}].scaffoldSha",
                               "missing approved scaffold", "pass --peer-scaffold or --peer-scaffolds")
        if not document["presets"]:
            report.problem(STRUCTURE, "presets", "missing preset",
                           "pass a populated --peer-preset file")
        if not report.problems and args.install == "apply":
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            write_document(path, text, force=False, report=report)
        for line in report.render():
            print(f"  {line}")
        if not report.problems and args.install == "plan":
            print(f"  will initialize policy: {path}")
            return EXIT_INSTALL_PENDING
        return report.exit_code()
    except OSError as exc:
        print(f"  policy setup failed for {path}: {exc}", file=sys.stderr)
        return EXIT_PATH if args.enable_peer else EXIT_OK


def _run_check(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    offending = [flag for flag, value in (
        ("--policy-id", args.policy_id), ("--archive-root", args.archive_root),
        ("--scheduler-policy", args.scheduler_policy), ("--repo", args.repo),
        ("--scaffold", args.scaffold), ("--scaffolds", args.scaffolds),
        ("--workspace-root", args.workspace_root),
        ("--pin-paths", args.pin_paths), ("--preset", args.preset), ("--grant", args.grant),
        ("--output", args.output), ("--write", args.write), ("--force", args.force),
    ) if value]
    if offending:
        return _usage(parser, f"--check is read-only and does not take {', '.join(offending)}")
    report = Report()
    evaluator_configs = _parse_pairs(report, args.evaluator_config, "evaluatorConfig",
                                    "config file")
    report.extended(check_policy_file(Path(args.check).expanduser(),
                                      workspace_dir=args.workspace_dir,
                                      evaluator_configs=evaluator_configs))
    for line in report.render():
        print(line)
    if report.problems:
        print(f"verdict: not usable ({len(report.problems)} problem(s))")
    else:
        print("verdict: usable by this tool's structure, hash and path checks; ask the host's "
              "orchestration.peerComposeOptions for the authoritative gaps[].")
    return report.exit_code()


if __name__ == "__main__":
    sys.exit(main())
