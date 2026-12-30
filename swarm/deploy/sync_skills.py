"""Plan host discovery links and user policy blocks together. No writes in check mode."""
import argparse
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile

CODE = Path(__file__).resolve().parents[1]
AGENTS = {
    "trae": ("TRAE_HOME", "AGENTS.md"),
    "codex": ("CODEX_HOME", "AGENTS.md"),
    "claude": ("CLAUDE_CONFIG_DIR", "CLAUDE.md"),
}
BEGIN = "<!-- BEGIN ORCA-PLATFORM-POLICY -->"
END = "<!-- END -->"


def manifest(code=CODE):
    groups = json.loads((code / "skills/manifest.json").read_text(encoding="utf8"))
    if set(groups) != {"core", "general", "domain", "host"} or not all(
            isinstance(group, list) and group for group in groups.values()):
        raise ValueError("invalid skill scopes")
    names = sum(groups.values(), [])
    if len(set(names)) != len(names) or not all(re.fullmatch("[a-z][a-z0-9-]*", n) for n in names):
        raise ValueError("invalid or duplicate skill name")
    return groups


def required(groups):
    return tuple(groups["core"] + groups["general"])


def agent_paths(agent):
    var, rules = AGENTS[agent]
    home = Path(os.environ.get(var, "").strip() or Path.home() / ("." + agent)).expanduser()
    if not home.is_absolute():
        raise ValueError(f"{var} must be absolute")
    if agent == "codex" and (home / "AGENTS.override.md").is_file():
        rules = "AGENTS.override.md"
    return home / "skills", home / rules


def installed_agents():
    for agent in AGENTS:
        directory, rules = agent_paths(agent)
        if directory.parent.is_dir():
            yield agent, directory, rules


def policy(text, code=CODE):
    baseline = (code / "policy/platform-baseline.md").read_text(encoding="utf8").rstrip()
    if not baseline:
        raise ValueError("empty platform baseline")
    block = f"{BEGIN}\n{baseline}\n{END}"
    if BEGIN not in text:
        return text + ("\n" if text and not text.endswith("\n") else "") + block + "\n"
    start = text.index(BEGIN)
    stop = text.find(END, start)
    if (text.count(BEGIN) != 1 or stop < 0 or
            (start and text[start - 1] != "\n") or text[stop - 1] != "\n" or
            "<!--" in text[start + len(BEGIN):stop]):
        raise ValueError("malformed Orca policy block")
    return text[:start] + block + text[stop + len(END):]


def snapshot(path):
    if path.is_symlink():
        return {"link": os.readlink(path)}
    if not path.exists():
        return None
    if not path.is_file():
        raise ValueError(f"refusing to replace {path}")
    return {"text": path.read_bytes().decode(), "mode": stat.S_IMODE(path.stat().st_mode)}


def plan(code, root, pointer, directory, optional):
    groups = manifest(code)
    selected = set(required(groups)) | set(optional)
    names = sum(groups.values(), [])
    if selected.difference(names):
        raise ValueError("unknown optional skill")
    destinations = [(directory, None)]
    if directory.resolve() == (Path.home() / ".agents/skills").resolve():
        destinations.extend((d, r) for _, d, r in installed_agents())
    seen = set()
    for skills, rules in destinations:
        if ".system" in skills.resolve().parts or (rules and ".system" in rules.resolve().parts):
            raise ValueError(f"refusing to manage system directory: {skills}")
        if skills.resolve() not in seen:
            seen.add(skills.resolve())
            for name in names:
                path = skills / name
                wanted = {"link": str(pointer / "code/skills" / name)} if name in selected else None
                if not wanted and not path.is_symlink():
                    continue
                old = snapshot(path)
                if old == wanted:
                    continue
                if old:
                    if "link" not in old:
                        raise ValueError(f"refusing to replace {path}")
                    target = path.parent / old["link"]
                    if root.resolve() not in target.resolve().parents:
                        if not wanted:
                            continue
                        raise ValueError(f"installer does not manage {path}")
                yield str(path), old, wanted
        if rules:
            old = snapshot(rules)
            if old and "link" in old:
                raise ValueError(f"refusing to replace symlink {rules}")
            current = old or {"text": "", "mode": 0o600}
            wanted = dict(current, text=policy(current["text"], code))
            if wanted != old:
                yield str(rules), old, wanted


def replace(path, value):
    if value is None:
        path.unlink()
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        item = Path(tmp) / "item"
        if "link" in value:
            item.symlink_to(value["link"])
        else:
            item.write_bytes(value["text"].encode())
            item.chmod(value["mode"])
        os.replace(item, path)


def rollback(changes):
    errors = []
    for name, old, wanted in reversed(changes):
        try:
            path = Path(name)
            if snapshot(path) == wanted:
                replace(path, old)
        except OSError as exc:
            errors.append(str(exc))
    if errors:
        raise OSError("; ".join(errors))


def apply(changes, journal=None):
    if journal:
        with journal.open("x", encoding="utf8") as out:
            json.dump(changes, out)
    done = []
    try:
        for name, old, wanted in changes:
            path = Path(name)
            if snapshot(path) != old:
                raise ValueError(f"changed during install: {path}")
            replace(path, wanted)
            done.append((name, old, wanted))
    except BaseException:
        rollback(done)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--rollback", type=Path)
    parser.add_argument("--journal", type=Path)
    parser.add_argument("--code", type=Path, default=CODE)
    parser.add_argument("--artifact-root", type=Path, default=Path("/opt/swarm"))
    parser.add_argument("--pointer", type=Path)
    parser.add_argument("--skills-dir", type=Path, default=Path.home() / ".agents/skills")
    parser.add_argument("--enable-skill", action="append", default=[])
    args = parser.parse_args()
    if args.rollback:
        rollback(json.loads(args.rollback.read_text()))
        return 0
    root = args.artifact_root.absolute()
    pointer = (args.pointer or root / "current").absolute()
    changes = list(plan(args.code, root, pointer, args.skills_dir.absolute(), args.enable_skill))
    for name, _, _ in changes:
        print("  update", name)
    if args.apply:
        groups = manifest(args.code)
        for name in (*required(groups), *args.enable_skill):
            if not (pointer / "code/skills" / name / "SKILL.md").is_file():
                raise ValueError(f"missing published skill: {name}")
        apply(changes, args.journal)
        return 0
    return 3 if changes else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError, TypeError) as error:
        sys.exit(f"sync_skills: {error}")
