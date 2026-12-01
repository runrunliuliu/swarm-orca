"""Validate the handoff fields a Worker brief has to declare (issue #107).

Why this exists: five briefs of one Run stated only "the current worktree is the workspace". Three
of them named no archive directory and no version-pinned private-policy entry, and a Worker stopped
before its first action to ask for both (33.5 s of `ask` round trip); a fourth brief's writable
allowlist listed one file while its own fix item required two, which cost 58 s of expansion
requests. The root AGENTS.md rule was already correct - a dispatch states the working directory
*and* the archive directory - but nothing checked that a brief carried them, so "the input exists"
was silently read as "the brief says it".

What it checks: only the values a brief *declares*. Field presence, absolute and existing paths, the
two paths being different, a readable version-pinned policy entry, a non-empty relative allowlist,
and that every file a fix item declares is covered by that allowlist. It deliberately does not infer
which files a fix item "really" touches - that comparison stays in `swarm-orchestration` §4 step 2,
where a human reads the task. A checker that guessed would be a second, unauditable answer.

What it is not: a gate. Nothing in the dispatch path calls it, and a passing brief is not permission
to dispatch. It runs only when someone runs it, reads no other file, and changes no state.

Absence is a declaration: `none: <reason>` is a value, an empty field or a bare `none` is not.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

EXIT_OK = 0
EXIT_FAILED = 2

# The canonical heading is the one `swarm-orchestration` §4 shows; the Chinese form is accepted
# because briefs in this deployment are written in Chinese, and a checker that only understands the
# documented spelling would push authors back to free prose.
SECTION_HEADINGS = ("## Handoff paths", "## 交接路径")

WORKING = "working directory"
ARCHIVE = "archive directory"
POLICY = "private-policy entry"
ALLOWLIST = "writable allowlist"

FIELDS = (WORKING, ARCHIVE, POLICY, ALLOWLIST)

FIX_ITEM = re.compile(r"^fix item\s+(?P<id>[^:>]+?)\s*(?:->|:)\s*(?P<files>.+)$", re.IGNORECASE)
NONE_VALUE = re.compile(r"^none\b\s*(?:\((?P<paren>.*)\)|:(?P<colon>.*))?$", re.IGNORECASE)
VERSION_SPLIT = " @ "


def read_text(path):
    return Path(path).read_text(encoding="utf-8")


def is_readable(path):
    """Injected as a module-level name so its failure can be tested without a permission setup
    that root can read through."""
    return os.access(str(path), os.R_OK)


def section_body(text):
    """The lines of the first handoff section, or `None` when the brief has none."""
    lines = text.splitlines()
    for index, line in enumerate(lines):
        if line.strip() in SECTION_HEADINGS:
            body = []
            for line in lines[index + 1:]:
                if line.strip().startswith("#"):
                    break
                body.append(line)
            return body
    return None


def none_reason(value):
    """`(True, reason)` for an explicit `none ...` declaration, `(False, None)` otherwise."""
    match = NONE_VALUE.match(value.strip())
    if not match:
        return False, None
    return True, (match.group("paren") or match.group("colon") or "").strip()


def split_list(value):
    return [item.strip().strip("`") for item in value.split(",") if item.strip()]


def declared_keys(value):
    """A field value with the markdown emphasis a brief author uses (`**key**`, `` `key` ``)."""
    key = value.strip().strip("*`").strip()
    return key.lower()


def parse(text):
    """`(declarations, fix_items, problems)`: what the brief says, and what could not be read."""
    body = section_body(text)
    if body is None:
        return {}, [], [f"missing section: {' / '.join(SECTION_HEADINGS)}"]
    declarations = {}
    fix_items = []
    problems = []
    for line in body:
        stripped = line.strip()
        if not stripped.startswith(("-", "*")):
            continue
        content = stripped[1:].strip()
        if content.lower().startswith("fix item"):
            match = FIX_ITEM.match(content)
            if match is None:
                problems.append(f"fix item: expected `fix item <id> -> <path>, ...`: {content}")
                continue
            fix_items.append((match.group("id").strip(), split_list(match.group("files"))))
            continue
        key, separator, value = content.partition(":")
        if not separator:
            continue
        key = declared_keys(key)
        if key in declarations:
            problems.append(f"{key}: declared more than once in the handoff section")
            continue
        declarations[key] = value.strip().strip("`").strip()
    return declarations, fix_items, problems


def _absolute_path(field, value):
    if not value:
        return [f"{field}: declared empty; state a value or `none: <reason>`"]
    if not os.path.isabs(value):
        return [f"{field}: not an absolute path: {value}"]
    return []


def _existing_path(field, value, kind):
    if kind == "directory":
        if os.path.isdir(value):
            return []
        # A regular file where a directory is required is a different mistake from a typo'd path,
        # and the message should say which one, so the author is not sent looking for a missing file.
        if os.path.exists(value):
            return [f"{field}: not a directory: {value}"]
        return [f"{field}: no such directory: {value}"]
    return [] if os.path.exists(value) else [f"{field}: no such {kind}: {value}"]


def _relative_problem(field, value):
    if os.path.isabs(value):
        return f"{field}: must be repo-relative, not absolute: {value}"
    if ".." in Path(value).parts:
        return f"{field}: must not leave the repository: {value}"
    return None


def covers(allowlist_entry, declared):
    """True when `allowlist_entry` grants `declared`: the same path or a directory above it."""
    entry = allowlist_entry.rstrip("/")
    return declared == entry or declared.startswith(entry + "/")


def validate(text):
    """`(values, problems)` for one brief. Empty `problems` means every declared value is usable."""
    declarations, fix_items, problems = parse(text)
    values = {}

    for field in FIELDS:
        if field not in declarations:
            problems.append(f"{field}: not declared in the handoff section")

    working = declarations.get(WORKING)
    if working is not None:
        values[WORKING] = working
        is_none, _ = none_reason(working)
        if is_none:
            problems.append(
                f"{WORKING}: `none` is not a handoff path; every Worker is bound to a worktree")
        else:
            problems.extend(_absolute_path(WORKING, working))
            if working and os.path.isabs(working):
                problems.extend(_existing_path(WORKING, working, "directory"))

    archive = declarations.get(ARCHIVE)
    if archive is not None:
        values[ARCHIVE] = archive
        is_none, reason = none_reason(archive)
        if is_none:
            if not reason:
                problems.append(f"{ARCHIVE}: `none` needs a reason: `none: <reason>`")
            values[ARCHIVE] = f"none: {reason}" if reason else "none"
        else:
            problems.extend(_absolute_path(ARCHIVE, archive))
            if archive and os.path.isabs(archive):
                problems.extend(_existing_path(ARCHIVE, archive, "directory"))
                if working and os.path.isabs(working) and os.path.realpath(archive) == \
                        os.path.realpath(working):
                    problems.append(
                        f"{ARCHIVE}: the working directory is not an archive; the two absolute "
                        f"paths must differ: {archive}")

    policy = declarations.get(POLICY)
    if policy is not None:
        values[POLICY] = policy
        is_none, reason = none_reason(policy)
        if is_none:
            if not reason:
                problems.append(f"{POLICY}: `none` needs a reason: `none: <reason>`")
            values[POLICY] = f"none: {reason}" if reason else "none"
        else:
            entry, separator, version = policy.rpartition(VERSION_SPLIT)
            if not separator:
                problems.append(
                    f"{POLICY}: needs the pinned version as `<path>{VERSION_SPLIT}<version>`: "
                    f"{policy}")
                entry, version = policy, ""
            problems.extend(_absolute_path(POLICY, entry))
            if entry and os.path.isabs(entry):
                if not os.path.exists(entry):
                    problems.append(f"{POLICY}: no such entry: {entry}")
                elif not is_readable(entry):
                    problems.append(f"{POLICY}: entry is not readable: {entry}")
            values[POLICY] = f"{entry}{VERSION_SPLIT}{version}" if version else entry

    allowlist_text = declarations.get(ALLOWLIST)
    allowed = []
    if allowlist_text is not None:
        values[ALLOWLIST] = allowlist_text
        is_none, reason = none_reason(allowlist_text)
        if is_none:
            if not reason:
                problems.append(f"{ALLOWLIST}: `none` needs a reason: `none: <reason>`")
            values[ALLOWLIST] = f"none: {reason}" if reason else "none"
        else:
            allowed = split_list(allowlist_text)
            if not allowed:
                problems.append(
                    f"{ALLOWLIST}: empty; list the writable paths or declare `none: <reason>`")
            for entry in allowed:
                problem = _relative_problem(ALLOWLIST, entry)
                if problem:
                    problems.append(problem)

    for identifier, files in fix_items:
        if not files:
            problems.append(f"fix item {identifier}: no files declared")
            continue
        for declared in files:
            problem = _relative_problem(f"fix item {identifier}", declared)
            if problem:
                problems.append(problem)
                continue
            if not allowed:
                if allowlist_text is not None:
                    problems.append(
                        f"fix item {identifier}: declares {declared} but the allowlist grants "
                        f"nothing; widen the allowlist or name who does that file")
                continue
            if not any(covers(entry, declared) for entry in allowed):
                problems.append(
                    f"fix item {identifier}: {declared} is not covered by the allowlist "
                    f"({', '.join(allowed)})")

    values["fix items"] = {identifier: files for identifier, files in fix_items}
    return values, problems


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Check the handoff fields a Worker brief declares. Validates declared values "
                    "only; it neither reads the task nor authorizes a dispatch.")
    parser.add_argument("brief", nargs="+", help="brief file (markdown)")
    parser.add_argument("--json", action="store_true", help="report as one JSON object")
    args = parser.parse_args(argv)

    results = []
    for name in args.brief:
        try:
            text = read_text(name)
        except OSError as error:
            results.append({"brief": name, "ok": False,
                            "problems": [f"unreadable brief: {error.strerror or error}"]})
            continue
        values, problems = validate(text)
        results.append({"brief": name, "ok": not problems, "problems": problems, "values": values})

    ok = all(result["ok"] for result in results)
    if args.json:
        print(json.dumps({"ok": ok, "briefs": results}, ensure_ascii=False, indent=2))
    else:
        for result in results:
            for problem in result["problems"]:
                print(f"brief_check: {result['brief']}: {problem}", file=sys.stderr)
        if ok:
            print(f"brief_check: {len(results)} brief(s) ok")
    return EXIT_OK if ok else EXIT_FAILED


if __name__ == "__main__":
    sys.exit(main())
