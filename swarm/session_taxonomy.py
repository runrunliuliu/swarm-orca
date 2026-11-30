"""What a tool call *is*, independent of which agent wrote it down.

Two measured surprises live here: `traex-tui` names its tools `Bash`/`Read`/`Agent` (so matching is
case-insensitive), and `2>&1`/`| tail` are plumbing rather than file writes (treating them as edits
invented eight edits in a session with none). Runner commands are also normalised past their output
filter, because a re-run with `| grep` instead of `| tail` is the same test run.
"""

from __future__ import annotations

import os
import re


SHELL_TOOLS = frozenset({"bash", "exec_command", "run_command", "shell", "terminal"})
EDIT_TOOLS = frozenset({"edit", "write", "edit_file", "write_file", "apply_patch", "multi_edit",
                        "replace", "notebookedit"})
READ_TOOLS = frozenset({"read", "read_file", "view_file", "cat", "readmultiple"})
SEARCH_TOOLS = frozenset({"grep", "rg", "glob", "find_by_name", "fast_search", "search_web",
                          "grepsearch", "globsearch"})
ORCHESTRATION_TOOLS = frozenset({"agent", "task", "invoke_subagent", "send_message", "sendmessage",
                                 "swarm", "manage_task", "manage_subagents", "run_workflow"})
# A redirect that writes a file. `2>&1` and `>&2` are plumbing, not edits; ignoring that difference
# turned a delivery session with zero file writes into "8 edits" in the first pass.
FILE_REDIRECT = re.compile(r"(?<![0-9&])>{1,2}\s*(?![&\s])")
TEST_HINTS = ("run_blast.sh", "run_offline.sh", "-m unittest", "-m pytest", "vitest ")

SEARCH_COMMANDS = frozenset({"grep", "egrep", "fgrep", "rg", "ag", "ack", "fd", "fdfind", "find"})
READ_COMMANDS = frozenset({"cat", "sed", "head", "tail", "nl", "ls", "stat", "readlink", "sha256sum",
                           "wc", "diff", "file", "jq", "echo", "printf", "which", "type"})
MUTATE_COMMANDS = frozenset({"mkdir", "cp", "mv", "rm", "touch", "tee", "truncate", "chmod"})
GIT_READ_SUBCOMMANDS = frozenset({"show", "diff", "status", "log", "ls-files", "rev-parse", "grep",
                                  "blame", "describe", "cat-file", "branch"})
GIT_MUTATE_SUBCOMMANDS = frozenset({"apply", "restore", "revert", "commit", "merge", "rebase",
                                    "cherry-pick", "stash"})
GIT_REMOTE_SUBCOMMANDS = frozenset({"push", "fetch", "pull", "remote", "tag"})
ORCHESTRATION_HINTS = ("orca worktree", "orca orchestration", "orca terminal", "orca incident",
                       "rpc.py", "start-grant", "coordinator_launch", "worker-show", "gh pr ",
                       "gh issue ")

def classify_tool(name, arguments):
    """Map one tool call to one canonical kind. Never guesses an unknown tool into a known one."""
    tool = (name or "").strip().lower()
    if tool in ORCHESTRATION_TOOLS:
        return "orchestration"
    if tool in SEARCH_TOOLS:
        return "search"
    if tool in READ_TOOLS:
        return "read"
    if tool in EDIT_TOOLS:
        return "edit"
    if tool not in SHELL_TOOLS:
        return "exec_other"
    command = arguments.get("command") or arguments.get("cmd") or ""
    if not isinstance(command, str) or not command.strip():
        return "exec_other"
    kinds = [_classify_segment(segment) for segment in _segments(command)]
    for kind in ("orchestration", "test", "edit", "search", "read"):
        if kind in kinds:
            return kind
    return "exec_other"


def _segments(command):
    for segment in re.split(r"&&|\|\||;|\n|\|", command):
        segment = segment.strip()
        if segment and not re.fullmatch(r"cd\s+\S+", segment):
            yield segment


def _classify_segment(segment):
    raw_head = segment.split()[0]
    head = raw_head.strip("'\"")
    if "/" in head:
        head = os.path.basename(head.rstrip("/"))
    rest = segment[len(raw_head):]
    if head in SEARCH_COMMANDS or head.endswith("fast_search.py"):
        return "search"
    if head == "git":
        return _classify_git(rest)
    if head in ("pytest", "vitest", "unittest") or any(hint in segment for hint in TEST_HINTS):
        return "test"
    if head in ("gh", "orca") or any(hint in segment for hint in ORCHESTRATION_HINTS):
        return "orchestration"
    if head in MUTATE_COMMANDS or FILE_REDIRECT.search(segment) or (head == "sed" and " -i" in segment):
        return "edit"
    if head in READ_COMMANDS:
        return "read"
    return "exec_other"


def _classify_git(rest):
    sub = (rest.split() or [""])[0]
    if sub in GIT_READ_SUBCOMMANDS:
        return "read"
    if sub in GIT_MUTATE_SUBCOMMANDS:
        return "edit"
    if sub in GIT_REMOTE_SUBCOMMANDS:
        return "orchestration"
    if sub == "checkout" and "--" in rest:
        return "edit"
    return "read"

TOOLS_CALL = re.compile(r"tools\.([A-Za-z_][A-Za-z0-9_]*)\(")
CMD_IN_TEXT = re.compile(r'"cmd"\s*:\s*"((?:[^"\\]|\\.)*)"')


def _command_key(command):
    """Normalise a shell command so the same work maps to the same key: drop `cd` prefixes, collapse
    whitespace. The preview is kept on the call (truncated) as evidence, the key only for grouping."""
    if not isinstance(command, str) or not command.strip():
        return None
    text = re.sub(r"\s+", " ", command).strip()
    text = re.sub(r"^(?:cd \S+ && )+", "", text)
    # The same test run is the same work even when the output filter changed: in the measured case the
    # second run differed only by `| tail -8` vs `| grep -E "^(OK"`, because the first output was
    # truncated. Keep the invocation, drop its plumbing - but only for runners, so two greps with
    # different patterns stay two different commands.
    runner = (text.split("|")[0].split(";")[0].strip())
    if any(hint in runner for hint in TEST_HINTS) or runner.split()[:1] and runner.split()[0] in ("pytest", "vitest"):
        return runner[:400]
    return text[:400]


def _custom_call_commands(text):
    text = text if isinstance(text, str) else ""
    found = []
    for match in TOOLS_CALL.finditer(text):
        command = CMD_IN_TEXT.search(text[match.end():match.end() + 600])
        found.append(_command_key(command.group(1).encode().decode("unicode_escape", "ignore"))
                     if command else None)
    return found


def _custom_call_kinds(name, text):
    """`custom_tool_call.input` is a script that calls `tools.<Name>(...)`; the useful tools are the
    inner ones (`exec_command`, `apply_patch`, `SendMessage`), not the wrapper `exec`. A script that
    runs three commands is three calls - counting the wrapper once would understate the work."""
    text = text if isinstance(text, str) else ""
    found = []
    for match in TOOLS_CALL.finditer(text):
        inner = match.group(1)
        arguments = {}
        command = CMD_IN_TEXT.search(text[match.end():match.end() + 600])
        if command:
            arguments["command"] = command.group(1).encode().decode("unicode_escape", "ignore")
        found.append((inner.lower(), classify_tool(inner, arguments)))
    if not found:
        return [((name or "").lower(), classify_tool(name, {}))]
    return found
