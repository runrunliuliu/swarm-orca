#!/usr/bin/env python3
"""Report, read-only, whether a project can start swarm work on this host.

Contract: docs/deploy/control-plane-publish.md §6. Five blocks are reported: the
control plane in use, the private-policy overlay it ships, the skills this agent can actually
read, the project's own material, and the plan that would be used. Nothing is created, launched
or written; `max_workers` is always reported as unconfirmed because only the user may set it.

Exit codes: 0 ready, 2 usage, 78 blocked (the report lists the reasons).
"""

import argparse
import json
import os
import posixpath
import socket
import sys
from pathlib import Path

from deploy.publish_control_plane import (IDENTITY, MANIFEST, MARKDOWN_LINK, REFERENCE_LINK,
                                          Failure, inspect_artifact, without_code)

from deploy import sync_skills

EXIT_BLOCKED = 78

REQUIRED_SKILLS = sync_skills.required(sync_skills.manifest())

# The two upstream skills whose bodies are private: `code/skills/<name>` stays a discovery stub and
# the readable body ships as `overlay/<name>/SKILL.md`. They are the private-policy entries a session
# must be able to open from the selected artifact, so readiness validates them against that artifact.
OVERLAY_SKILLS = ("orca-cli", "orchestration")

# Universal inputs every execution path needs; adapters are reported but not required here.
REQUIRED_CONFIG = ("coordinator-model.json", "worker-model-profiles.json")
ADAPTER_CONFIG = ("coordinator-runtime.json", "trae-coordinator-tui-runtime.json",
                  "trae-coordinator-runtime.json")

AGENTS = ("agents", *sync_skills.AGENTS)

PROJECT_ROLE_SKILL_DIRS = (".agents/skills", ".trae/skills", ".claude/skills", ".codex/skills")


def frontmatter_name(path):
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    if not text.startswith("---"):
        return None
    for line in text.splitlines()[1:]:
        if line.strip() == "---":
            break
        if line.startswith("name:"):
            return line.split(":", 1)[1].strip().strip("\"'")
    return None


def default_artifact_root():
    """Machine- or user-level artifact root; respects SWARM_ARTIFACT_ROOT when set."""
    return os.environ.get("SWARM_ARTIFACT_ROOT") or "/opt/swarm"


def default_pointer_path():
    """Default control-plane pointer symlink; explicit --pointer always wins."""
    explicit = os.environ.get("SWARM_POINTER")
    if explicit:
        return explicit
    return str(Path(default_artifact_root()).expanduser() / "current")


def skill_block(agent, override=None):
    env_skills = os.environ.get("SWARM_SKILLS_DIR") if agent in ("agents", "pi") else None
    if override or env_skills:
        candidates = [Path(override or env_skills).expanduser()]
    elif agent in sync_skills.AGENTS:
        skills_dir = sync_skills.agent_paths(agent)[0]
        # Rules-only agents (skills=None) still read the canonical fan-out root.
        candidates = [skills_dir] if skills_dir else [Path.home() / ".agents/skills"]
    else:
        candidates = [Path.home() / ".agents/skills"]
    directory = next((path for path in candidates if path.is_dir()), None)
    block = {"agent": agent, "directory": str(directory) if directory else None,
             "required": {}, "missing": [], "mismatched": []}
    if directory is None:
        block["missing"] = list(REQUIRED_SKILLS)
        return block
    for name in REQUIRED_SKILLS:
        path = directory / name / "SKILL.md"
        if not path.is_file():
            block["missing"].append(name)
            continue
        declared = frontmatter_name(path)
        resolved = str(path.resolve())
        if declared != name:
            block["mismatched"].append({"name": name, "declared": declared})
        block["required"][name] = {"path": resolved, "declared": declared}
    return block


def check_installed_skills(skills, code):
    problems = []
    baseline_code = Path(code) if code else sync_skills.CODE
    checks = {skills["agent"]: skills}
    installed = skills["installed"] = {}
    checked_rules = set()
    for agent, directory, rules in sync_skills.installed_agents():
        if skills["agent"] not in ("agents", agent):
            continue
        if directory is not None and agent not in checks:
            check = installed[agent] = checks[agent] = skill_block(
                agent, str(directory))
            for name in check["missing"] + [item["name"] for item in check["mismatched"]]:
                problems.append(f"skills-invalid: {agent}/{name}")
        if rules is None or rules.resolve() in checked_rules:
            continue
        checked_rules.add(rules.resolve())
        try:
            text = rules.read_bytes().decode()
            if rules.is_symlink() or sync_skills.policy(text, baseline_code) != text:
                problems.append(f"policy-drift: {rules}")
        except (OSError, ValueError):
            problems.append(f"policy-invalid: {rules}")
    if code and Path(code).name == "code":
        for agent, check in checks.items():
            for name, item in check["required"].items():
                expected = Path(code) / "skills" / name / "SKILL.md"
                if Path(item["path"]) != expected.resolve():
                    problems.append(f"skills-wrong-target: {agent}/{name}")
    return problems


def project_block(project):
    block = {"path": str(project), "agentsMd": (project / "AGENTS.md").is_file(),
             "bindingFile": (project / ".orca" / "swarm-binding.json").is_file(),
             "roleSkills": []}
    for relative in PROJECT_ROLE_SKILL_DIRS:
        base = project / relative
        if not base.is_dir():
            continue
        for child in sorted(base.iterdir()):
            if (child / "SKILL.md").is_file():
                block["roleSkills"].append("%s/%s" % (relative, child.name))
    return block


def control_plane(*, pointer=None, directory=None):
    """Resolve the control plane without ever searching parent directories."""
    if directory:
        root, source = Path(directory).expanduser().resolve(), "argument"
        if not root.is_dir():
            return {"state": "invalid", "path": str(root), "reason": "control-plane-missing",
                    "source": source}
        if not (root / ".swarm-build.json").is_file():
            return dev_checkout(root, source)
        try:
            report = inspect_artifact(root)
        except Failure as error:
            return {"state": "invalid", "path": str(root), "reason": str(error), "source": source}
        return released(root, report, source)
    root = Path(pointer or default_pointer_path()).expanduser()
    if not root.is_symlink():
        state = "missing" if not root.exists() else "invalid"
        reason = "pointer-missing" if state == "missing" else "pointer-not-a-symlink"
        return {"state": state, "path": str(root), "reason": reason, "source": "pointer"}
    if not root.exists():
        return {"state": "dangling", "path": str(root), "reason": "pointer-dangling",
                "source": "pointer"}
    target = root.resolve()
    try:
        report = inspect_artifact(target)
    except Failure as error:
        if str(error).startswith("identity-missing"):
            checkout = dev_checkout(target, "pointer")
            if checkout["state"] == "dev-checkout":
                return checkout
        return {"state": "invalid", "path": str(target), "reason": str(error), "source": "pointer"}
    return released(target, report, "pointer")


def released(root, report, source):
    tree = report.get("source") or {}
    layout = tree.get("layout") or "workspace"
    if layout == "standalone":
        config_source = tree.get("configSource") or "public-baseline"
        return {"state": "ok", "path": str(root), "buildId": report.get("buildId"),
                "identityKind": report.get("identityKind"), "source": source,
                "sourceTree": tree, "reason": None,
                "layout": "standalone",
                "configSource": config_source,
                "superproject": "standalone",
                "privateInputs": "config-dir" if config_source == "config-dir" else "none"}
    return {"state": "ok", "path": str(root), "buildId": report.get("buildId"),
            "identityKind": report.get("identityKind"), "source": source,
            "sourceTree": report.get("source"), "reason": None,
            "layout": "workspace",
            # What the recorded pin actually binds. `commit` is the historical shape: one commit
            # for the whole source root. `none` means the root is a plain directory, so the pin is
            # the swarm-orca commit plus the content digest that names these exact bytes.
            "superproject": tree.get("superproject") or "commit",
            "privateInputs": tree.get("privateInputs") or "commit"}


def dev_checkout(root, source):
    if (root / "swarm-orca" / "swarm").is_dir():
        layout = "workspace"
    elif (root / "swarm").is_dir():
        layout = "standalone"
    else:
        return {"state": "invalid", "path": str(root), "reason": "not-a-control-plane-or-source-root",
                "source": source}
    result = {"state": "dev-checkout", "path": str(root), "buildId": None, "source": source,
              "layout": layout,
              "sourceTree": None,
              "reason": "variable source checkout: usable for local trials, never as a pin source"}
    if layout == "standalone":
        result["configSource"] = "public-baseline"
    return result


def artifact_included(root):
    """The file paths the selected artifact's identity says it ships, or None when unreadable."""
    try:
        identity = json.loads((root / IDENTITY).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    included = identity.get("included")
    if not isinstance(included, list) or not all(isinstance(item, str) for item in included):
        return None
    return set(included)


def overlay_links(root, included):
    """Count overlay links and list those that do not resolve inside this artifact.

    Publish deliberately skips `overlay/` because those documents are authored where the deployer
    reads them. The installed artifact is a different layout, so the reader's copy is checked here:
    a relative target that does not resolve to a shipped file is a dead private-policy reference.
    """
    checked, broken = 0, []
    overlay = root / "overlay"
    for path in sorted(overlay.rglob("*.md")):
        relative = path.relative_to(root).as_posix()
        if path.is_symlink():
            broken.append("%s -> (symlink)" % relative)
            continue
        try:
            text = without_code(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError):
            broken.append("%s -> (unreadable)" % relative)
            continue
        for target in MARKDOWN_LINK.findall(text) + REFERENCE_LINK.findall(text):
            if target.startswith(("#", "/", "mailto:")) or "://" in target:
                continue
            written = target.split("#")[0].split("?")[0]
            if not written:
                continue
            checked += 1
            resolved = posixpath.normpath(posixpath.join(posixpath.dirname(relative), written))
            if resolved in included:
                continue
            broken.append("%s -> %s" % (relative, target))
    return checked, sorted(set(broken))


def overlay_block(plane):
    """The private-policy entry inside a released artifact: readable, version-bound, resolvable."""
    block = {"state": "unchecked", "path": None, "buildId": None, "entries": {},
             "referencesChecked": 0, "brokenReferences": [], "reasons": []}
    if plane.get("state") != "ok":
        block["reason"] = "not-a-released-artifact"
        return block
    if plane.get("layout") == "standalone":
        block.update(state="not-applicable", buildId=plane.get("buildId"),
                     reason="standalone-layout-no-private-overlay")
        return block
    root = Path(plane["path"])
    overlay = root / "overlay"
    block.update(path=str(overlay), buildId=plane.get("buildId"))
    if overlay.is_symlink() or not overlay.is_dir():
        block["state"] = "invalid"
        block["reasons"].append("overlay-missing: %s" % overlay)
        return block
    included = artifact_included(root)
    if included is None:
        block["state"] = "invalid"
        block["reasons"].append("overlay-identity-unreadable: %s" % (root / IDENTITY))
        return block
    for name in OVERLAY_SKILLS:
        relative = "overlay/%s/SKILL.md" % name
        path = root / relative
        if path.is_symlink() or not path.is_file():
            block["reasons"].append("overlay-entry-missing: %s" % relative)
            continue
        declared = frontmatter_name(path)
        block["entries"][name] = {"path": str(path), "declared": declared,
                                  "listed": relative in included}
        if declared != name:
            block["reasons"].append("overlay-entry-name-mismatch: %s" % name)
        # `inspect_artifact` already ties every shipped file to the manifest; this states the
        # contract the reader relies on: the body belongs to the buildId the pointer selected.
        if relative not in included:
            block["reasons"].append("overlay-entry-unlisted: %s" % relative)
    checked, broken = overlay_links(root, included | {IDENTITY, MANIFEST})
    block["referencesChecked"] = checked
    block["brokenReferences"] = broken
    block["reasons"].extend("overlay-reference-broken: %s" % item for item in broken)
    block["state"] = "invalid" if block["reasons"] else "ok"
    return block


def config_inputs(plane):
    """Report the inputs the launch plan would use; missing required files block."""
    root = Path(plane["path"])
    layout = plane.get("layout") or "workspace"
    if plane["state"] == "dev-checkout":
        if layout == "standalone":
            code, config_dir, config_source = root / "swarm", root / "swarm", "public-baseline"
        else:
            code, config_dir, config_source = root / "swarm-orca" / "swarm", root / "swarm", "workspace-private"
    elif layout == "standalone":
        if plane.get("configSource") == "config-dir":
            code, config_dir, config_source = root / "code", root / "config", "config-dir"
        else:
            code, config_dir, config_source = root / "code", root / "code", "public-baseline"
    else:
        code, config_dir, config_source = root / "code", root / "private", "artifact-private"
    block = {"codeRoot": str(code), "configDir": str(config_dir),
             "configSource": config_source,
             "launcher": ((code / "coordinator_launch.py").is_file()
                          and not (code / "coordinator_launch.py").is_symlink()),
             "codeSymlink": code.is_symlink(),
             "required": {}, "adapters": {}, "missing": []}
    for name in REQUIRED_CONFIG:
        path = config_dir / name
        block["required"][name] = {"path": str(path), "present": path.is_file(),
                                   "sha256": sha256(path) if path.is_file() else None}
        if not path.is_file():
            block["missing"].append(name)
    for name in ADAPTER_CONFIG:
        path = config_dir / name
        if path.is_file():
            block["adapters"][name] = {"path": str(path), "sha256": sha256(path)}
    if not block["launcher"]:
        block["missing"].append("coordinator_launch.py")
    return block

def sha256(path):
    import hashlib
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def plan_block(config, project):
    argv = [sys.executable, "-B",
            str(Path(config["codeRoot"]) / "coordinator_launch.py"),
            "--model-config", config["required"]["coordinator-model.json"]["path"]]
    return {"argv": argv, "env": {"SWARM_WORKER_PROFILES":
                                  config["required"]["worker-model-profiles.json"]["path"]},
            "cwd": str(project), "maxWorkers": "unconfirmed: the user must confirm a positive integer",
            "note": "plan only: this tool never launches an Agent, a Run or a service"}


def blocking_reasons(plane, skills, project, config, require_pin, expected=None, overlay=None):
    reasons = []
    if plane["state"] in ("invalid", "dangling"):
        reasons.append("control-plane-%s: %s" % (plane["state"], plane.get("reason")))
    if plane["state"] == "missing":
        reasons.append("control-plane-missing: no pointer and no --control-plane")
    if plane["state"] == "dev-checkout" and require_pin:
        reasons.append("control-plane-dev-checkout: not a pin source")
    if plane["state"] == "ok" and require_pin:
        if plane.get("identityKind") != "provenance":
            reasons.append("control-plane-legacy-identity: provenance is not bound to the buildId")
        tree = plane.get("sourceTree") or {}
        if tree.get("dirty"):
            reasons.append("control-plane-dirty: published from a modified source")
        if tree.get("unpinned"):
            reasons.append("control-plane-unpinned: published without a pinned source")
    reasons += ["skills-missing: %s" % name for name in skills["missing"]]
    reasons += ["skills-name-mismatch: %s" % item["name"] for item in skills["mismatched"]]
    if not project["agentsMd"]:
        reasons.append("project-agents-missing: %s" % project["path"])
    reasons += ["config-missing: %s" % name for name in config["missing"]]
    if config.get("codeSymlink"):
        reasons.append("config-symlink: %s" % config.get("codeRoot"))
    if overlay:
        reasons += overlay.get("reasons", [])
    for name, digest in (expected or {}).items():
        entry = config["required"].get(name) or config["adapters"].get(name)
        if entry is None:
            reasons.append("config-unexpected: %s" % name)
        elif (entry.get("sha256") or "").lower() != digest.lower():
            reasons.append("config-hash-mismatch: %s" % name)
    return reasons


def expected_config_hashes(pairs):
    """Parse `--expect-config name=sha256`; a malformed pair is a usage error, not a pass."""
    expected = {}
    for pair in pairs or []:
        name, _, digest = pair.partition("=")
        if not name or len(digest) != 64:
            raise ValueError("expected NAME=<64 hex sha256>, got %r" % pair)
        expected[name] = digest
    return expected


OVERRIDE_SCHEMA_VERSION = 1
OVERRIDE_KEYS = frozenset({"schemaVersion", "label", "hostnames", "verifiedOn", "paths",
                           "runtime", "projectSetups"})
OVERRIDE_PATH_KEYS = ("worktreeBase", "artifactRoot", "serverCli")


def default_override_path():
    """Where the host-local values live; a host that installs elsewhere sets the directory."""
    directory = (os.environ.get("SWARM_HOST_OVERRIDE_DIR")
                 or str(Path(default_artifact_root()).expanduser() / "hosts"))
    return Path(directory).expanduser() / ("%s.json" % socket.gethostname())


def host_override(path):
    """Validate the host-local values; never invent, merge silently or search directories."""
    target = Path(path).expanduser() if path else default_override_path()
    block = {"state": "missing", "path": str(target), "label": None, "sha256": None,
             "paths": {}, "pathsResolved": {}, "runtime": {}, "projectSetups": {},
             "explicit": bool(path), "reasons": []}
    if not target.is_file():
        block["reasons"].append("host-override-missing: %s" % target)
        return block

    def refuse(reason):
        block["state"] = "invalid"
        block["reasons"].append(reason)
        return block

    try:
        data = load_strict_json(target.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        return refuse("host-override-invalid-json: %s" % error)
    if not isinstance(data, dict):
        return refuse("host-override-invalid-json: not an object")
    unknown = sorted(set(data) - OVERRIDE_KEYS)
    if unknown:
        return refuse("host-override-unknown-key: %s" % ", ".join(unknown))
    if data.get("schemaVersion") != OVERRIDE_SCHEMA_VERSION:
        return refuse("host-override-schema-unsupported: %r" % data.get("schemaVersion"))
    hostnames = data.get("hostnames")
    if not isinstance(hostnames, list) or not hostnames \
            or not all(isinstance(item, str) and item for item in hostnames):
        return refuse("host-override-invalid-value: hostnames must be a non-empty list of strings")
    if socket.gethostname() not in hostnames:
        return refuse("host-override-host-mismatch: %s not in %s"
                      % (socket.gethostname(), hostnames))
    paths = data.get("paths", {})
    if not isinstance(paths, dict):
        return refuse("host-override-invalid-value: paths")
    resolved_paths = {}
    for name, value in sorted(paths.items()):
        if name not in OVERRIDE_PATH_KEYS:
            return refuse("host-override-unknown-key: paths.%s" % name)
        if not isinstance(value, str) or not value.startswith("/"):
            return refuse("host-override-not-absolute: paths.%s" % name)
        target_path = Path(value)
        if target_path.is_symlink():
            return refuse("host-override-symlink: paths.%s" % name)
        if name == "serverCli":
            if not (target_path.is_file() and os.access(target_path, os.X_OK)):
                return refuse("host-override-server-cli-not-executable: %s" % value)
        elif not target_path.is_dir():
            return refuse("host-override-path-missing: paths.%s" % name)
        resolved_paths[name] = str(target_path.resolve())
    runtime = data.get("runtime", {})
    if not isinstance(runtime, dict):
        return refuse("host-override-invalid-value: runtime")
    for name, value in sorted(runtime.items()):
        if not isinstance(value, str) or not value:
            return refuse("host-override-invalid-value: runtime.%s" % name)
    setups = data.get("projectSetups", {})
    if not isinstance(setups, dict):
        return refuse("host-override-invalid-value: projectSetups")
    for name, value in sorted(setups.items()):
        if not isinstance(value, str) or not value:
            return refuse("host-override-invalid-value: projectSetups.%s" % name)
    block.update(state="ok", label=data.get("label"), sha256=sha256(target),
                 paths=dict(paths), pathsResolved=resolved_paths, runtime=dict(runtime),
                 projectSetups=dict(setups))
    return block


def load_strict_json(text):
    """Parse JSON but refuse duplicate keys: last-wins would hide what the hash covers."""
    def no_duplicates(pairs):
        seen = {}
        for key, value in pairs:
            if key in seen:
                raise ValueError("duplicate key %r" % key)
            seen[key] = value
        return seen
    return json.loads(text, object_pairs_hook=no_duplicates)


def report(args):
    project = Path(args.project).expanduser().resolve()
    plane = control_plane(pointer=args.pointer, directory=args.control_plane)
    skills = skill_block(args.agent, args.skills_dir)
    project_info = project_block(project)
    config = config_inputs(plane) if plane["state"] in ("ok", "dev-checkout") else \
        {"codeRoot": None, "configDir": None, "launcher": False, "required": {},
         "adapters": {}, "missing": []}
    override = host_override(args.host_override)
    overlay = overlay_block(plane)
    reasons = blocking_reasons(plane, skills, project_info, config, args.require_pin,
                               expected_config_hashes(args.expect_config), overlay)
    custom = os.environ.get("SWARM_SKILLS_DIR") if args.agent in ("agents", "pi") else None
    canonical = (Path.home() / ".agents/skills").resolve()
    if not args.skills_dir and (not custom or Path(custom).expanduser().resolve() == canonical):
        reasons.extend(check_installed_skills(skills, config["codeRoot"]))
    # An explicitly requested override is fail-closed; an implicit one is only reported, so a
    # generic project can still be planned without any host-local values.
    if args.host_override or args.require_host_override:
        reasons.extend(override["reasons"])
    elif override["state"] == "missing":
        override["reasons"] = []
    artifacts, artifacts_source = resolve_path(args.artifacts, override, "artifactRoot")
    if artifacts:
        if not Path(artifacts).is_dir():
            reasons.append("artifacts-dir-missing: %s" % artifacts)
    server_cli, server_cli_source = resolve_path(None, override, "serverCli")
    plan = plan_block(config, project) if not reasons else None
    if plan is not None:
        plan["paths"] = {
            "artifacts": {"value": artifacts, "source": artifacts_source},
            "serverCli": {"value": server_cli, "source": server_cli_source},
        }
        plan["runtime"] = {"default": override["runtime"].get("default"),
                           "source": "host-override" if override["state"] == "ok" else "unset"}
    return {"ready": not reasons,
            "controlPlane": plane,
            "overlay": overlay,
            "skills": skills,
            "project": project_info,
            "config": config,
            "hostOverride": override,
            "plan": plan,
            "blocking": reasons}


def resolve_path(explicit, override, key):
    """Explicit flag > host override > unset. No default path is invented."""
    if explicit:
        return explicit, "explicit"
    if override["state"] == "ok" and override["paths"].get(key):
        return override["paths"][key], "host-override"
    return None, "unset"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--project", required=True, help="project directory to report on")
    parser.add_argument("--pointer", default=None,
                        help="control-plane symlink (default $SWARM_POINTER or "
                             "$SWARM_ARTIFACT_ROOT/current or /opt/swarm/current)")
    parser.add_argument("--control-plane", default=None,
                        help="explicit artifact directory or dev source root; skips the pointer")
    parser.add_argument("--agent", default="agents", choices=sorted(AGENTS),
                        help="which agent's skill installation to report")
    parser.add_argument("--skills-dir", default=None, help="override the skill directory (tests, audits)")
    parser.add_argument("--artifacts", default=None, help="artifact/evidence root that must exist")
    parser.add_argument("--host-override", default=None, metavar="PATH",
                        help="host-local values file (default $SWARM_HOST_OVERRIDE_DIR/<host>.json "
                             "or $SWARM_ARTIFACT_ROOT/hosts/<host>.json)")
    parser.add_argument("--require-host-override", action="store_true",
                        help="block when the host-local values are absent or invalid")
    parser.add_argument("--expect-config", action="append", default=[], metavar="NAME=SHA256",
                        help="require this config file's sha256; repeatable")
    parser.add_argument("--require-pin", action="store_true",
                        help="block a dev checkout; request a pinned, released control plane")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)

    try:
        expected_config_hashes(args.expect_config)
    except ValueError as error:
        parser.error(str(error))
    result = report(args)
    if args.json:
        print(json.dumps(result, indent=2, sort_keys=True))
    else:
        plane = result["controlPlane"]
        print("ready: %s" % ("yes" if result["ready"] else "no"))
        extra = ""
        if plane.get("layout") == "standalone":
            extra = " layout=standalone config=%s" % plane.get("configSource", "public-baseline")
        print("control plane: %s %s%s" % (plane["state"], plane.get("path"), extra))
        overlay = result["overlay"]
        print("overlay: %s %s buildId=%s entries=%d references=%d broken=%d"
              % (overlay["state"], overlay["path"], overlay["buildId"],
                 len(overlay["entries"]), overlay["referencesChecked"],
                 len(overlay["brokenReferences"])))
        for name, entry in sorted(overlay["entries"].items()):
            print("overlay entry: %s %s declared=%s listed=%s"
                  % (name, entry["path"], entry["declared"], entry["listed"]))
        print("skills: %s/%d missing=%s"
              % (result["skills"]["agent"], len(result["skills"]["required"]),
                 result["skills"]["missing"] or "none"))
        override = result["hostOverride"]
        print("host override: %s %s" % (override["state"], override["path"]))
        print("project: AGENTS.md=%s binding=%s roleSkills=%d"
              % (result["project"]["agentsMd"], result["project"]["bindingFile"],
                 len(result["project"]["roleSkills"])))
        if result["plan"]:
            print("plan: %s" % " ".join(result["plan"]["argv"]))
            worker_profiles = result["config"]["required"].get("worker-model-profiles.json")
            if worker_profiles and worker_profiles.get("path"):
                print("worker_profiles: SWARM_WORKER_PROFILES=%s sha256=%s"
                      % (worker_profiles["path"], worker_profiles.get("sha256")))
            print("max_workers: %s" % result["plan"]["maxWorkers"])
        for reason in result["blocking"]:
            print("blocked: %s" % reason)
    return 0 if result["ready"] else EXIT_BLOCKED


if __name__ == "__main__":
    sys.exit(main())
