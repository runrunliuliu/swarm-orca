"""What a tool call *is*, independent of which agent wrote it down.

Two measured surprises live here: `traex-tui` names its tools `Bash`/`Read`/`Agent` (so matching is
case-insensitive), and `2>&1`/`| tail` are plumbing rather than file writes (treating them as edits
invented eight edits in a session with none). Runner commands are also normalised past their output
filter, because a re-run with `| grep` instead of `| tail` is the same test run.

Two per-call facts the slicer cannot reconstruct later are extracted here as well, because the raw
arguments are only available while parsing: what a search actually looked for (`search_terms`) and
whether a test run covered the whole suite or a selected subset (`test_scope`). Both are recorded by
`annotate_call`, and both answer "unknown" rather than guess - a runner this module does not know is
not counted as a full suite, and a flag value is never mistaken for a search pattern.
"""

from __future__ import annotations

import os
import re
import shlex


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

#: What a test invocation covered, for the test-cost dimension. `None` means the call does not say
#: (a `--list` / `--dry-run` selection runs nothing, and an unrecognised runner is unknown rather
#: than "the whole suite": reading it as `full` would invent a cost nobody measured).
FULL_SCOPE = "full"
TARGETED_SCOPE = "targeted"

SEARCH_COMMANDS = frozenset({"grep", "egrep", "fgrep", "rg", "ag", "ack", "fd", "fdfind", "find"})
READ_COMMANDS = frozenset({"cat", "sed", "head", "tail", "nl", "ls", "stat", "readlink", "sha256sum",
                           "wc", "diff", "file", "jq", "echo", "printf", "which", "type"})
MUTATE_COMMANDS = frozenset({"mkdir", "cp", "mv", "rm", "touch", "tee", "truncate", "chmod"})
GIT_READ_SUBCOMMANDS = frozenset({"show", "diff", "status", "log", "ls-files", "rev-parse",
                                  "blame", "describe", "cat-file", "branch"})
GIT_MUTATE_SUBCOMMANDS = frozenset({"apply", "restore", "revert", "commit", "merge", "rebase",
                                    "cherry-pick", "stash"})
GIT_REMOTE_SUBCOMMANDS = frozenset({"push", "fetch", "pull", "remote", "tag"})
ORCHESTRATION_HINTS = ("orca worktree", "orca orchestration", "orca terminal", "orca incident",
                       "rpc.py", "start-grant", "coordinator_launch", "worker-show", "gh pr ",
                       "gh issue ")

def classify_tool(name, arguments, shell_tools=SHELL_TOOLS):
    """Map one tool call to one canonical kind. Never guesses an unknown tool into a known one.

    ``shell_tools`` lets an adapter whose transcript names its shell differently (devin's
    ``exec``/``get_output``) reuse the same command classification instead of degrading every
    call to ``exec_other``.
    """
    tool = (name or "").strip().lower()
    if tool in ORCHESTRATION_TOOLS:
        return "orchestration"
    if tool in SEARCH_TOOLS:
        return "search"
    if tool in READ_TOOLS:
        return "read"
    if tool in EDIT_TOOLS:
        return "edit"
    if tool not in shell_tools:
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


# --- search patterns and test scope -------------------------------------------------------
# Two per-call facts the slicer cannot derive afterwards (the raw arguments are gone by then): what a
# search looked for, and whether a test run covered the whole suite. Both are recorded at parse time
# by `annotate_call`, and both are conservative on purpose - an unreadable pattern or an unrecognised
# runner is None, never a guess.

#: Argument names that carry a search pattern. Deliberately *not* `path`/`file`: naming a file does
#: not say what was looked for in it.
PATTERN_ARGUMENTS = ("pattern", "query", "regex", "glob", "search", "name")
#: Flags whose value is a pattern (`grep -e X`, `rg --regexp X`).
PATTERN_FLAGS = ("-e", "--regexp")
#: Flags that filter *paths* rather than state a pattern; their value is skipped, not reported.
FILTER_VALUE_FLAGS = ("-g", "--glob", "--iglob")
#: Flags whose value is a file of patterns; the file name is not the pattern.
PATTERN_FILE_FLAGS = ("-f", "--file")
#: `find` states its pattern as a flag value, not as the first positional.
FIND_PATTERN_FLAGS = ("-name", "-iname", "-path", "-wholename", "-ilname", "-regex", "-ipath")
SHELL_SEPARATORS = frozenset({"|", "||", "&&", ";", "&"})
#: Runners that always run the whole suite unless a selector is given.
SUITE_RUNNERS = ("run_offline.sh",)
#: unittest selectors that narrow a run to a subset (`-s` is a start directory, not a selector).
UNITTEST_NARROWERS = ("-p", "-k")
#: Command wrappers that prefix a documented invocation, peeled before the head is read.
WRAPPERS = frozenset({"env", "time", "command", "exec", "nohup", "sudo"})
#: Node package runners: the real command is the next token (`node <script>`, `npx vitest run`).
NODE_WRAPPERS = frozenset({"node", "npx", "pnpm", "yarn", "npm"})
ASSIGNMENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
#: Flags in a search argv whose next token is a value, not the pattern (`rg --max-depth 3 P`).
#: `-r` is deliberately absent: recursive in `grep`, a replacement value in `rg`, and skipping the
#: next token on the wrong reading would swallow the pattern itself.
GREP_VALUE_FLAGS = ("-A", "--after-context", "-B", "--before-context", "-C", "--context",
                    "-m", "--max-count", "--max-depth", "-M", "--max-columns",
                    "-j", "--threads", "--encoding", "--include", "--exclude",
                    "--exclude-dir", "--exclude-from", "--type", "--type-not", "-t",
                    "--ignore-file", "--path-separator", "--sort", "--sortr", "--pre",
                    "--pre-glob", "--replace")
#: `-E` is `--encoding` (takes a value) for ripgrep but the extended-regex boolean for `grep`, so it
#: cannot sit in the shared table above: skipping its value for `grep -E PATTERN` would swallow the
#: pattern and report the path instead.
RG_VALUE_FLAGS = ("-E",)
#: `fd` value flags; its pattern is the first positional once these are skipped.
FD_VALUE_FLAGS = ("-t", "--type", "-e", "--extension", "-d", "--max-depth", "-E", "--exclude",
                  "-g", "--glob", "-S", "--size", "--changed-within", "--changed-before",
                  "-o", "--owner", "-x", "--exec", "-X", "--exec-batch")


def search_terms(name, arguments=None, command=None):
    """The patterns a search looked for, as written.

    Two channels: a structured search tool states its pattern in an argument, a shell search states
    it in argv. Kept verbatim because the rule that consumes them asks an exact question ("is this a
    name the generated index already maps to a file and line range?"), which a normalised pattern
    cannot answer.
    """
    terms = []
    block = arguments if isinstance(arguments, dict) else {}
    if (name or "").strip().lower() in SEARCH_TOOLS:
        for key in PATTERN_ARGUMENTS:
            value = block.get(key)
            if isinstance(value, str) and value.strip():
                terms.append(value.strip())
    if isinstance(command, str):
        for segment in _shell_segments(command):
            terms.extend(_segment_search_terms(segment))
    unique = []
    for term in terms:
        if term and term not in unique:
            unique.append(term)
    return unique[:8]


def test_scope(command):
    """Did this test invocation cover the whole suite, a selected subset, or neither?

    `None` is not a failure: `run_offline.sh --list` and `run_blast.sh --dry-run` select without
    running, and a runner this module does not know must stay unknown rather than be counted as a
    full suite.
    """
    if not isinstance(command, str):
        return None
    for segment in _shell_segments(command):
        scope = _segment_test_scope(segment)
        if scope is not None:
            return scope
    return None


#: Argument names that name the thing a wait/poll call observes (a cell, a task, a query).
#: Recorded facts only: whichever key the source used, the value is kept verbatim so the
#: efficiency collector can key polling series on a real object instead of a brand name.
OBJECT_ARGUMENT_KEYS = ("cell_id", "session_id", "target", "object_id", "query_id",
                        "run_id", "job_id")
#: Truthy argument flags that record a *requested* escalation/permission need. This is a
#: parameter the agent passed, not proof a human approved anything — the efficiency
#: observer labels it `permission_request`, never `human_approval`.
ESCALATION_ARGUMENTS = ("require_escalated", "escalate", "need_approval", "request_approval")
#: Sandbox permission argument names whose ``require_escalated`` value records the same
#: kind of request. Kept separate from the boolean flags because the value is an enum,
#: not a truthy flag — matching is on the parsed argument, never a substring scan.
SANDBOX_PERMISSION_KEYS = ("sandbox_permissions", "sandboxPermissions")
SANDBOX_ESCALATED = "require_escalated"


def poll_object(arguments):
    block = arguments if isinstance(arguments, dict) else {}
    for key in OBJECT_ARGUMENT_KEYS:
        value = block.get(key)
        if isinstance(value, bool):
            continue
        if isinstance(value, (str, int)) and str(value).strip():
            return str(value).strip()
    return None


def annotate_call(call, arguments=None):
    """Attach the per-call facts to a parsed call, in the one place both modules agree on."""
    call["search_terms"] = search_terms(call.get("name"), arguments, call.get("command"))
    call["test_scope"] = (test_scope(call.get("command")) if call.get("kind") == "test" else None)
    call["read_target"] = (read_target(call.get("name"), arguments, call.get("command"))
                           if call.get("kind") == "read" else None)
    call["edit_paths"] = (edit_paths(call.get("name"), arguments, call.get("command"))
                          if call.get("kind") == "edit" else None)
    call["poll_object"] = poll_object(arguments)
    # A caller may pre-set the flag (script-inner calls carry it per call); recorded
    # arguments only ever add to it, never clear it.
    call["requires_escalation"] = bool(call.get("requires_escalation")) \
        or _truthy_flag(arguments, ESCALATION_ARGUMENTS) \
        or _sandbox_escalated(arguments)
    return call


def _truthy_flag(block, keys):
    args = block if isinstance(block, dict) else {}
    for key in keys:
        value = args.get(key)
        if value is True or (isinstance(value, str) and value.strip().lower()
                             in ("true", "1", "yes")):
            return True
    return False


def _sandbox_escalated(block):
    """``sandbox_permissions: "require_escalated"`` on a parsed argument dict."""
    args = block if isinstance(block, dict) else {}
    for key in SANDBOX_PERMISSION_KEYS:
        value = args.get(key)
        if isinstance(value, str) and value.strip().lower() == SANDBOX_ESCALATED:
            return True
    return False


#: Argument names a read tool uses for the file it opened.
READ_PATH_KEYS = ("file_path", "path", "Path", "file", "filename")
#: Argument names for the first line read (1-based), how many lines, and an absolute last line.
READ_OFFSET_KEYS = ("offset", "start_line", "startLine", "line", "from")
READ_COUNT_KEYS = ("limit", "lines", "count")
READ_END_KEYS = ("end_line", "endLine", "to")


def read_target(name, arguments=None, command=None):
    """Which file a read opened, and which line range of it, or None when the call does not say.

    `end = None` means "to end of file" (`cat f`, or a read tool given no offset/limit), which
    overlaps every other range in that file. A shape this function cannot decide returns None and is
    not counted: guessing a range for `head f`'s implied 10 lines would let the overlap arithmetic
    invent a duplicate read.
    """
    block = arguments if isinstance(arguments, dict) else {}
    if (name or "").strip().lower() in READ_TOOLS:
        path = _first_text(block, READ_PATH_KEYS)
        if not path:
            return None
        start = _first_int(block, READ_OFFSET_KEYS)
        count = _first_int(block, READ_COUNT_KEYS)
        end = _first_int(block, READ_END_KEYS)
        if end is None and count:
            end = (start or 1) + count - 1
        if start is None and end is None:
            return {"path": path, "start": 1, "end": None, "source": "arguments"}
        return {"path": path, "start": start or 1, "end": end, "source": "arguments"}
    if isinstance(command, str):
        for segment in _shell_segments(command):
            target = _segment_read_target(segment)
            if target:
                return target
    return None


def _first_text(block, keys):
    for key in keys:
        value = block.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def _first_int(block, keys):
    for key in keys:
        value = block.get(key)
        if isinstance(value, bool):
            continue
        if isinstance(value, int):
            return value
        if isinstance(value, str) and value.strip().isdigit():
            return int(value.strip())
    return None


def _segment_read_target(tokens):
    head, rest = _peel(tokens)
    if not head:
        return None
    if head == "cat":
        paths = [token for token in rest if not _is_flag(token)]
        return {"path": paths[0], "start": 1, "end": None, "source": "command"} if len(paths) == 1 else None
    if head == "sed":
        return _sed_target(rest)
    if head == "head":
        return _head_target(rest)
    return None


def _sed_target(tokens):
    """`sed -n 'A,Bp' f` -> lines A..B. Anything else (in-place, substitutions) is not a read."""
    if "-n" not in tokens and "--quiet" not in tokens and "--silent" not in tokens:
        return None
    paths = [token for token in tokens if not _is_flag(token)]
    script = next((token for token in paths if re.fullmatch(r"\d+(?:,\d+|,\+\d+)?p", token)), None)
    if script is None:
        return None
    others = [token for token in paths if token != script]
    if len(others) != 1:
        return None
    start_text, _, end_text = script[:-1].partition(",")
    start = int(start_text)
    if not end_text:
        end = start
    elif end_text.startswith("+"):
        end = start + int(end_text[1:])
    else:
        end = int(end_text)
    return {"path": others[0], "start": start, "end": end, "source": "command"}


def _head_target(tokens):
    """`head -n N f` / `head -N f` -> lines 1..N. A bare `head f` implies 10 lines but states nothing."""
    count, path, index = None, None, 0
    while index < len(tokens):
        token = tokens[index]
        if token in ("-n", "--lines") and index + 1 < len(tokens):
            count = tokens[index + 1]
            index += 2
            continue
        if re.fullmatch(r"-\d+", token):
            count = token[1:]
            index += 1
            continue
        if not _is_flag(token):
            path = token if path is None else path
        index += 1
    if not path or not (count or "").isdigit():
        return None
    return {"path": path, "start": 1, "end": int(count), "source": "command"}


def _shell_segments(command):
    """argv-ish segments: `shlex` keeps a quoted `a|b` pattern whole, unlike splitting on `|`.

    It also puts a spaced pipe in its own token, so the split below is still the shell's. A line the
    tokenizer refuses (unbalanced quote, `$(...)`) falls back to whitespace splitting, which can only
    lose precision, never invent a term.
    """
    try:
        tokens = shlex.split(command, posix=True)
    except ValueError:
        tokens = command.split()
    segment = []
    for token in tokens:
        if token in SHELL_SEPARATORS:
            if segment:
                yield _without_cd(segment)
            segment = []
        else:
            segment.append(token)
    if segment:
        yield _without_cd(segment)


def _without_cd(tokens):
    if len(tokens) >= 2 and tokens[0] == "cd" and not tokens[1].startswith("-"):
        return tokens[2:]
    return tokens


def _peel(tokens):
    """(head, rest) once the wrappers that prefix a documented command are gone.

    The documented invocations are `PYTHONPATH=.:tests python3 -B -m unittest ...` and
    `node node_modules/vitest/vitest.mjs run ...`. Without this the head reads as a variable
    assignment or as `node`, and every one of them classified as unknown.
    """
    tokens = list(tokens)
    while tokens:
        head = tokens[0]
        if ASSIGNMENT.match(head):
            tokens = tokens[1:]
            continue
        if head in WRAPPERS:
            tokens = tokens[1:]
            if tokens[:1] == ["-u"]:  # `env -u VAR python3 ...`
                tokens = tokens[2:]
            continue
        if head in NODE_WRAPPERS:
            rest = tokens[1:]
            if rest[:1] in (["run"], ["exec"]):
                rest = rest[1:]
            if not rest:
                return "", []
            tokens = rest
            continue
        break
    if not tokens:
        return "", []
    return _head(tokens[0]), tokens[1:]


def _head(word):
    head = word.strip("'\"")
    if "/" in head:
        head = os.path.basename(head.rstrip("/"))
    return head


def _is_flag(token):
    return token.startswith("-") and token != "-"


def _segment_search_terms(tokens):
    head, rest = _peel(tokens)
    if not head:
        return []
    if head == "git":
        # `git grep` is the repo-scoped form the search guard recommends; the pattern is its argv.
        return _grep_terms(rest[1:], "grep") if rest[:1] == ["grep"] else []
    if head.endswith("fast_search.py"):
        return _first_positional(rest)
    if head in ("python", "python3", "py"):
        # `python3 swarm/fast_search.py <pattern>`; the interpreter is not part of the question.
        script = next((token for token in rest if not _is_flag(token)), None)
        if script and _head(script).endswith("fast_search.py"):
            return _first_positional(rest[rest.index(script) + 1:])
        return []
    if head == "find":
        return _find_terms(rest)
    if head in ("fd", "fdfind"):
        return _fd_terms(rest)
    if head in SEARCH_COMMANDS:
        return _grep_terms(rest, head)
    return []


def _grep_terms(tokens, head="grep"):
    """`grep`/`rg`/`ag` argv: the pattern is the first positional (later ones are paths)."""
    terms, positionals, index = [], [], 0
    pattern_file = False
    while index < len(tokens):
        token = tokens[index]
        if token in PATTERN_FILE_FLAGS:
            # A file of patterns states no extractable pattern: do not fall through to a positional,
            # which is the search target (a path), not what was looked for.
            pattern_file = True
            index += 2
            continue
        if token in FILTER_VALUE_FLAGS or (head == "rg" and token in RG_VALUE_FLAGS):
            index += 2
            continue
        if token in PATTERN_FLAGS:
            if index + 1 < len(tokens):
                terms.append(tokens[index + 1])
            index += 2
            continue
        if token.startswith("--") and "=" in token:
            flag, _, value = token.partition("=")
            if flag in PATTERN_FLAGS:
                terms.append(value)
            if flag in PATTERN_FILE_FLAGS:
                pattern_file = True
            index += 1
            continue
        if token in GREP_VALUE_FLAGS:
            index += 2
            continue
        if not _is_flag(token):
            positionals.append(token)
        index += 1
    if positionals and not terms and not pattern_file:
        # A pattern flag already named the pattern, so every positional is a path.
        #
        # A numeric first positional is the leftover shape of a value flag this table does not know,
        # so the first name-like one wins - a pattern carrying a digit (`file_sha256`) is not purely
        # numeric and is unaffected.
        named = [term for term in positionals if not term.isdigit()]
        terms.append((named or positionals)[0])
    return [term for term in terms if term]


def _find_terms(tokens):
    terms, index = [], 0
    while index < len(tokens):
        if tokens[index] in FIND_PATTERN_FLAGS and index + 1 < len(tokens):
            terms.append(tokens[index + 1])
            index += 2
            continue
        index += 1
    return [term for term in terms if term]


def _first_positional(tokens):
    for token in tokens:
        if not _is_flag(token):
            return [token]
    return []


def _fd_terms(tokens):
    """`fd`/`fdfind` argv: the pattern is the first positional after its value flags are skipped."""
    index = 0
    while index < len(tokens):
        token = tokens[index]
        if token in FD_VALUE_FLAGS:
            index += 2
            continue
        if token.startswith("--") and "=" in token:
            index += 1
            continue
        if not _is_flag(token):
            return [token]
        index += 1
    return []


def _segment_test_scope(tokens):
    head, rest = _peel(tokens)
    if not head:
        return None
    if head in SUITE_RUNNERS:
        if "--list" in rest:
            return None  # selection only: no module runs, so no suite cost
        if "--modules" in rest or _any_flag(rest, UNITTEST_NARROWERS):
            return TARGETED_SCOPE
        return FULL_SCOPE
    if head == "run_blast.sh":
        return None if "--dry-run" in rest else TARGETED_SCOPE
    module = _python_module_runner(head, rest)
    if module == "unittest":
        return _unittest_scope(rest[rest.index("-m") + 2:])
    if module == "pytest":
        return _pytest_scope(rest[rest.index("-m") + 2:])
    if head == "unittest":
        return _unittest_scope(rest)
    if head == "pytest":
        return _pytest_scope(rest)
    if head.startswith("vitest"):
        return _pytest_scope(rest)
    return None


def _python_module_runner(head, rest):
    """`unittest` / `pytest` reached through `python -B -m <module>`, or None."""
    if head not in ("python", "python3", "py"):
        return None
    for index, token in enumerate(rest[:-1]):
        if token == "-m" and rest[index + 1] in ("unittest", "pytest"):
            return rest[index + 1]
    return None


def _any_flag(tokens, names):
    for token in tokens:
        if token in names or any(token.startswith(name + "=") for name in names):
            return True
    return False


def _unittest_scope(tokens):
    """Two shapes: `discover` (the whole tree unless narrowed) and named modules (a subset)."""
    if "discover" in tokens:
        return TARGETED_SCOPE if _any_flag(tokens, UNITTEST_NARROWERS) else FULL_SCOPE
    positionals = _positionals(tokens, values_of=("-p", "-s", "-k", "-t"))
    return TARGETED_SCOPE if positionals else FULL_SCOPE


def _pytest_scope(tokens):
    positionals = _positionals(tokens, values_of=("-k", "-m", "-c", "-n", "-p", "--maxfail",
                                                 "--config", "--rootdir", "--maxWorkers"))
    if positionals or _any_flag(tokens, ("-k", "-m")):
        return TARGETED_SCOPE
    # `vitest run --config C` on its own runs every test file the config discovers.
    return FULL_SCOPE


def _positionals(tokens, values_of=()):
    """Non-flag tokens, skipping the values of flags that take one and the `run` verb."""
    found, index = [], 0
    while index < len(tokens):
        token = tokens[index]
        if token in values_of:
            index += 2
            continue
        if token == "run":
            index += 1
            continue
        if not _is_flag(token):
            found.append(token)
        index += 1
    return found


#: Argument names an edit/write tool uses for the file it changes.
EDIT_PATH_KEYS = ("file_path", "filePath", "path", "Path", "file", "filename",
                  "notebook_path", "notebookPath", "target_file", "targetFile",
                  "target_path", "targetPath")

#: `*** Update File: <path>` (and the Add/Delete/Move-to forms) inside an apply_patch payload
#: name every file the patch touches - the only multi-file evidence the call carries.
PATCH_HEADER = re.compile(
    r"^\*\*\* (?:(?:Update|Add|Delete) File|Move to):[ \t]*(?P<path>.*?)\s*$", re.M)

HEREDOC = re.compile(r"(?<!<)<<-?\s*['\"]?([A-Za-z_][A-Za-z0-9_]*)")

#: sed flags that consume the next token as a script/file argument.
SED_VALUE_FLAGS = ("-e", "-f", "-l", "--expression", "--file", "--line-length")
#: Letters GNU/BSD sed accept clustered after one dash; `i` only means in-place inside this set,
#: so `-mind` (not a sed flag at all) cannot be mistaken for one.
SED_FLAG_LETTERS = frozenset("nefilrsuzE")
#: `cp`/`mv` flags that consume the next token.
COPY_VALUE_FLAGS = ("-t", "-S", "--target-directory", "--backup")


def edit_paths(name, arguments=None, command=None):
    """The files an edit-kind call touched, as written, or None when nothing resolves.

    Structured edit tools state the target in their arguments; shell edits are read off the
    command - `>`/`>>`/`&>` redirects, `sed -i` operands, `cp`/`mv` destinations, `tee`
    targets, and the path-taking `git checkout --`/`git restore` forms. `apply_patch`
    payloads name every file in `*** ... File:` headers. What cannot be resolved stays
    unresolved: the caller counts `None` instead of guessing a target, because a guessed
    path would be compared against the final diff as if it were evidence.
    """
    block = arguments if isinstance(arguments, dict) else {}
    tool = (name or "").strip().lower()
    found = []
    if tool in EDIT_TOOLS:
        found.extend(_argument_edit_paths(block, tool))
    # `call["command"]` is the grouping key - whitespace-collapsed and truncated - so the raw
    # command inside the arguments wins when it is there: heredocs and long commands survive.
    command_text = command
    for key in ("command", "cmd"):
        value = block.get(key)
        if isinstance(value, str) and value.strip():
            command_text = value
            break
    if isinstance(command_text, str) and command_text.strip():
        found.extend(_command_edit_paths(command_text))
    unique = []
    for path in found:
        if path and path not in unique:
            unique.append(path)
    return unique or None


def _string_values(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _string_values(item)
    elif isinstance(value, list):
        for item in value:
            yield from _string_values(item)


def _argument_edit_paths(block, tool):
    paths = [value.strip() for key in EDIT_PATH_KEYS
             if isinstance((value := block.get(key)), str) and value.strip()]
    # Headers are patch syntax: scanning every string of a `write` tool would read file
    # *content* that happens to contain them as targets.
    if "patch" in tool:
        for text in _string_values(block):
            paths.extend(match.group("path") for match in PATCH_HEADER.finditer(text))
    return paths


def _command_edit_paths(command):
    """Write targets across a whole command, line by line.

    Lines are scanned separately with a quote-aware tokenizer so quoted text such as
    `sed 's/a/>b/'` is payload, never a redirect, and redirect operators/targets are split
    out before the operand parsers see the argv. Heredoc bodies are skipped: everything
    between the `<<MARKER` line and the line that is only `MARKER` is data. A `cd <dir>`
    segment shifts the base for relative targets in the segments that follow it, since a
    relative target written after `cd` resolves against the new directory, not session cwd.
    """
    paths = []
    heredoc = None
    current_dir = None
    for line in command.split("\n"):
        if heredoc is not None:
            if line.strip() == heredoc:
                heredoc = None
            continue
        marker = HEREDOC.search(line)
        if marker:
            heredoc = marker.group(1)
        for words, redirects in _line_segments(_scan_shell_line(line)):
            if words and words[0] == "cd":
                if len(words) >= 2 and not words[1].startswith("-"):
                    current_dir = _join_edit_dir(current_dir, words[1])
                continue
            found = _segment_write_paths(words, redirects)
            paths.extend(_with_edit_base(path, current_dir) for path in found)
    return paths


def _scan_shell_line(line):
    """Quote-aware `(kind, text)` tokens: word / sep / redirect / fd_redirect / input / dup.

    A `>` inside a quoted string stays part of the word. Unquoted redirects are split off
    even when glued to a word (`a>b`, `2>/dev/null`); the digit prefix of an fd redirect is
    consumed rather than becoming part of the previous word.
    """
    tokens, word, in_word, quote = [], [], False, None
    index, length = 0, len(line)

    def flush():
        nonlocal word, in_word
        if in_word:
            tokens.append(("word", "".join(word)))
            word, in_word = [], False

    while index < length:
        char = line[index]
        if quote == "'":
            if char == "'":
                quote = None
            else:
                word.append(char)
            index += 1
            continue
        if quote == '"':
            if char == '"':
                quote = None
            elif char == "\\" and index + 1 < length and line[index + 1] in '"\\$`\n':
                if line[index + 1] != "\n":
                    word.append(line[index + 1])
                index += 1
            else:
                word.append(char)
            index += 1
            continue
        if char in " \t\r\n":
            flush()
            index += 1
            continue
        if char in "\"'":
            quote = char
            in_word = True
            index += 1
            continue
        if char == "\\":
            if index + 1 < length:
                if line[index + 1] != "\n":
                    word.append(line[index + 1])
                    in_word = True
                index += 2
            else:
                index += 1
            continue
        if char == ">" or (char == "&" and index + 1 < length and line[index + 1] == ">"):
            if char == "&":
                flush()
                operator = "&>>" if line.startswith("&>>", index) else "&>"
                tokens.append(("redirect", operator))
                index += len(operator)
                continue
            fd = bool(in_word) and all(mark.isdigit() for mark in word)
            if fd:
                word, in_word = [], False
            else:
                flush()
            operator = ">>" if line.startswith(">>", index) else ">"
            index += len(operator)
            if index < length and line[index] == "&":
                # `>&2` / `2>&1` duplicates a file descriptor; there is no file target.
                index += 1
                while index < length and (line[index].isdigit() or line[index] == "-"):
                    index += 1
                tokens.append(("dup", operator))
            else:
                tokens.append(("fd_redirect" if fd else "redirect", operator))
            continue
        if char == "<":
            flush()
            for operator in ("<<<", "<<-", "<<", "<"):
                if line.startswith(operator, index):
                    tokens.append(("input", operator))
                    index += len(operator)
                    break
            continue
        if char == "|":
            flush()
            operator = "||" if line.startswith("||", index) else "|"
            tokens.append(("sep", operator))
            index += len(operator)
            continue
        if char == "&":
            flush()
            if line.startswith("&&", index):
                tokens.append(("sep", "&&"))
                index += 2
            else:
                tokens.append(("sep", "&"))
                index += 1
            continue
        if char in "();":
            flush()
            tokens.append(("sep", char))
            index += 1
            continue
        word.append(char)
        in_word = True
        index += 1
    flush()
    return tokens


def _line_segments(tokens):
    """Split scanned tokens into `(words, redirect_targets)` per shell segment."""
    segments, words, redirects, index = [], [], [], 0
    while index < len(tokens):
        kind, value = tokens[index]
        if kind == "word":
            words.append(value)
        elif kind == "sep":
            if words or redirects:
                segments.append((words, redirects))
            words, redirects = [], []
        elif kind in ("redirect", "fd_redirect"):
            if index + 1 < len(tokens) and tokens[index + 1][0] == "word":
                index += 1
                if kind == "redirect":
                    redirects.append(tokens[index][1])
        elif kind == "input":
            # An input redirection's file / heredoc marker is not a write target or operand.
            if index + 1 < len(tokens) and tokens[index + 1][0] == "word":
                index += 1
        index += 1
    if words or redirects:
        segments.append((words, redirects))
    return segments


def _join_edit_dir(current_dir, target):
    if os.path.isabs(target) or target.startswith("~"):
        return target
    return os.path.join(current_dir, target) if current_dir else target


def _with_edit_base(path, current_dir):
    if not current_dir or os.path.isabs(path) or path.startswith("~"):
        return path
    return os.path.join(current_dir, path)


def _segment_write_paths(words, redirects):
    head, rest = _peel(words)
    if head in ("[[", "((", "[", "test"):
        return []  # `[[ a > b ]]` compares strings; the `>` is not a redirect.
    paths = list(redirects)
    paths.extend(_command_write_paths(head, rest))
    return paths


def _command_write_paths(head, rest):
    if head == "sed":
        return _sed_write_targets(rest)
    if head in ("cp", "mv"):
        return _copy_move_targets(rest)
    if head == "tee":
        return [token for token in rest if not _is_flag(token)]
    if head == "git":
        return _git_write_targets(rest)
    return []


def _sed_in_place(token):
    if token == "--in-place" or token.startswith("--in-place="):
        return True
    if not token.startswith("-") or token.startswith("--"):
        return False
    body = token[1:]
    # `-i.bak` / `-i~`: the flag with a non-letter suffix attached.
    if body.startswith("i") and (len(body) == 1 or not body[1].isalpha()):
        return True
    return "i" in body and all(char in SED_FLAG_LETTERS for char in body)


def _sed_write_targets(tokens):
    in_place = any(_sed_in_place(token) for token in tokens)
    if not in_place:
        return []
    positionals, has_script_flag = [], False
    index = 0
    while index < len(tokens):
        token = tokens[index]
        if token == "--":
            positionals.extend(tokens[index + 1:])
            break
        if token == "-i" and index + 1 < len(tokens) and \
                (tokens[index + 1] == "" or tokens[index + 1].startswith(".")):
            index += 2  # BSD `sed -i SUFFIX`: the separate suffix is not a file.
            continue
        if token in SED_VALUE_FLAGS:
            has_script_flag = True
            index += 2
            continue
        if token.startswith("--") and "=" in token and \
                token.split("=", 1)[0] in SED_VALUE_FLAGS:
            has_script_flag = True
            index += 1
            continue
        if _is_flag(token):
            index += 1
            continue
        positionals.append(token)
        index += 1
    if has_script_flag:
        return positionals
    # Without `-e`/`-f` the first positional is the sed script; the rest are files. A lone
    # positional cannot be told apart from a missing script, so it resolves to nothing.
    return positionals[1:] if len(positionals) > 1 else []


def _copy_move_targets(tokens):
    target_dir = False
    positionals = []
    index = 0
    while index < len(tokens):
        token = tokens[index]
        if token == "--":
            positionals.extend(tokens[index + 1:])
            break
        if token in ("-t", "--target-directory"):
            target_dir = True
            index += 2
            continue
        if any(token.startswith(flag + "=") for flag in ("--target-directory", "--backup")):
            index += 1
            continue
        if token in COPY_VALUE_FLAGS:
            index += 2
            continue
        if token.startswith("-t") and not token.startswith("--") and len(token) > 2:
            target_dir = True
            index += 1
            continue
        if not token.startswith("--") and token.startswith("-") and len(token) > 2 \
                and "t" in token[1:]:
            target_dir = True
            index += 2  # `-rt dir a b`: the cluster's `-t` consumes the next token
            continue
        if _is_flag(token):
            index += 1
            continue
        positionals.append(token)
        index += 1
    if target_dir:
        # `cp -t dir a b` writes dir/a dir/b; the leaf names are not in the argv.
        return []
    return [positionals[-1]] if len(positionals) >= 2 else []


RESTORE_VALUE_FLAGS = ("-s", "--source", "--conflict", "--pathspec-from-file")


def _git_restore_paths(args):
    paths, index = [], 0
    while index < len(args):
        token = args[index]
        if token == "--":
            paths.extend(args[index + 1:])
            break
        if token in RESTORE_VALUE_FLAGS:
            index += 2  # `-s HEAD` / `--source HEAD`: the revision is not a path
            continue
        if token.startswith("--") and "=" in token and \
                token.split("=", 1)[0] in RESTORE_VALUE_FLAGS:
            index += 1
            continue
        if token.startswith("-s") and not token.startswith("--") and len(token) > 2:
            index += 1  # `-sHEAD`
            continue
        if _is_flag(token):
            index += 1
            continue
        paths.append(token)
        index += 1
    return paths


def _git_write_targets(rest):
    if not rest:
        return []
    sub, args = rest[0], rest[1:]
    if sub == "checkout":
        if "--" not in args:
            return []  # a branch checkout names a revision, not a file
        return [token for token in args[args.index("--") + 1:] if not _is_flag(token)]
    if sub == "restore":
        return _git_restore_paths(args)
    return []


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
    if sub == "grep":
        # `git grep` is the repo-scoped search the guard recommends; it is a search, not a read,
        # so the search-tax rule (which reads only `kind == "search"`) can see it.
        return "search"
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
# `cmd` appears both as a JSON-style `"cmd": "..."` key and as a bare `cmd:` key whose
# value is a double-quoted, single-quoted or no-interpolation backtick string. Anything
# else (an identifier, a call, `${...}`/`$(...)` interpolation) is dynamic: the script is
# never executed or guessed, so those yield no command at all.
CMD_IN_TEXT = re.compile(
    r'(?<![A-Za-z0-9_$])["\']?cmd["\']?\s*:\s*'
    r'(?:"((?:[^"\\]|\\.)*)"|\'((?:[^\'\\]|\\.)*)\'|`([^`]*)`)'
    r'(?=\s*[,}\)])')


_LITERAL_ESCAPES = {"n": "\n", "r": "\r", "t": "\t", "b": "\b", "f": "\f", "v": "\v",
                    "0": "\0", "\\": "\\", '"': '"', "'": "'", "`": "`", "/": "/"}


def _decode_literal(raw):
    """Decode backslash escapes in a quoted literal while preserving non-ASCII characters.

    `unicode_escape` treats the UTF-8 bytes as latin-1, corrupting a path like `中文.py`;
    this walks the string as characters instead."""
    out, index, length = [], 0, len(raw)
    while index < length:
        char = raw[index]
        if char != "\\":
            out.append(char)
            index += 1
            continue
        if index + 1 >= length:
            break
        escape = raw[index + 1]
        if escape == "u" and index + 6 <= length:
            try:
                out.append(chr(int(raw[index + 2:index + 6], 16)))
                index += 6
                continue
            except ValueError:
                pass
        if escape == "x" and index + 4 <= length:
            try:
                out.append(chr(int(raw[index + 2:index + 4], 16)))
                index += 4
                continue
            except ValueError:
                pass
        out.append(_LITERAL_ESCAPES.get(escape, escape))
        index += 2
    return "".join(out)


def _script_command(text):
    """The static `cmd:` literal inside one `tools.<Name>(...)` window, or None.

    Returns the decoded command text, not the grouping key: classification needs the
    whole string, `_command_key` is applied by the caller that stores the key."""
    match = CMD_IN_TEXT.search(text)
    if not match:
        return None
    quoted, single, backtick = match.groups()
    if backtick is not None:
        if '${' in backtick or '$(' in backtick:
            return None
        return backtick
    raw = quoted if quoted is not None else single
    if raw is None:
        return None
    return _decode_literal(raw)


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


def _call_span_end(text, start):
    """Index just past the ``)`` closing the call whose ``(`` sits before ``start``.

    ``start`` is the position right after ``tools.<Name>(``. The scan is
    quote-aware (single, double and backtick strings, backslash escapes) so a
    paren inside a string literal cannot end the span early, and there is no
    fixed character window: a static argument 800+ chars into the call is still
    inside its own boundary, and a key belonging to the *next* ``tools.X(...)``
    call is never attributed to this one. An unbalanced script returns the end
    of the text — syntactically the rest is inside the unclosed call."""
    depth = 1
    quote = None
    escaped = False
    index = start
    while index < len(text):
        char = text[index]
        if quote is not None:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == quote:
                quote = None
        elif char in "\"'`":
            quote = char
        elif char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                return index + 1
        index += 1
    return len(text)


def _custom_call_spans(text):
    """``(match, argument_text)`` per ``tools.<Name>(`` occurrence — the argument
    text stops at that call's own closing paren, never at a fixed window."""
    text = text if isinstance(text, str) else ""
    return [(match, text[match.end():_call_span_end(text, match.end())])
            for match in TOOLS_CALL.finditer(text)]


def _custom_call_commands(text):
    return [_command_key(_script_command(span))
            for _, span in _custom_call_spans(text)]


#: Static escalation arguments inside a script call's own argument span:
#: ``sandbox_permissions``/``sandboxPermissions`` whose value is the
#: ``require_escalated`` enum, or a truthy ``require_escalated`` flag. Parsed
#: per call boundary — a flag on one inner call never marks its neighbour.
SCRIPT_ESCALATION = re.compile(
    r'(?<![A-Za-z0-9_$])["\']?'
    r'(sandbox_permissions|sandboxPermissions|require_escalated|requireEscalated)'
    r'["\']?\s*:\s*'
    r'(?:"((?:[^"\\]|\\.)*)"|\'((?:[^\'\\]|\\.)*)\'|`([^`]*)`'
    r'|([A-Za-z_$][\w$]*|true|false|null|[0-9]+(?:\.[0-9]+)?))')


def _string_ranges(text):
    """``(start, end)`` of every quoted literal — single, double, backtick.

    Used to keep argument matching out of string interiors: ``cmd:"echo
    sandbox_permissions: ..."`` is command *text*, not an argument."""
    ranges = []
    quote = None
    escaped = False
    start = 0
    for index, char in enumerate(text):
        if quote is not None:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == quote:
                ranges.append((start, index + 1))
                quote = None
        elif char in "\"'`":
            quote = char
            start = index
    if quote is not None:
        ranges.append((start, len(text)))
    return ranges


def _inside_ranges(position, ranges):
    return any(start < position < end for start, end in ranges)


def _script_escalation(span):
    ranges = _string_ranges(span)
    for match in SCRIPT_ESCALATION.finditer(span):
        # A key *inside* a string literal is payload text (e.g. a cmd echoing
        # the words), not an argument. ``match.start()`` sits on the opening
        # quote for a quoted key, so ``start < pos`` keeps `"key":` valid.
        if _inside_ranges(match.start(), ranges):
            continue
        key, quoted, single, backtick, bare = match.groups()
        if key.startswith("sandbox"):
            # Only a quoted string literal can carry the enum value; a bare
            # identifier is a variable reference — dynamic, never guessed.
            literal = quoted if quoted is not None else (
                single if single is not None else backtick)
            if literal is None or "${" in literal:
                continue
            if literal.strip().strip("\"'`").strip().lower() == SANDBOX_ESCALATED:
                return True
        else:
            if bare is not None:
                # Bare code: only the JS boolean/number literals count; any
                # other identifier is a variable — dynamic, not a flag.
                if bare.strip() not in ("true", "1"):
                    continue
            else:
                literal = quoted if quoted is not None else (
                    single if single is not None else backtick)
                if literal is None or "${" in literal:
                    continue
                if literal.strip().strip("\"'`").strip().lower() \
                        not in ("true", "1", "yes"):
                    continue
            return True
    return False


def _custom_call_escalations(text):
    """Per-inner-call escalation flags, parallel to ``_custom_call_commands``."""
    return [_script_escalation(span) for _, span in _custom_call_spans(text)]


#: Static string arguments inside a script call's own span. Only keys a write/read tool
#: actually uses are extracted - a bare identifier or an interpolated string is dynamic
#: and yields nothing, same contract as ``cmd:``.
SCRIPT_STRING_ARG = re.compile(
    r'(?<![A-Za-z0-9_$])["\']?'
    r'(file_path|filePath|path|Path|file|filename|notebook_path|notebookPath|'
    r'target_file|targetFile|input|patch|diff|cmd|command)'
    r'["\']?\s*:\s*'
    r'(?:"((?:[^"\\]|\\.)*)"|\'((?:[^\'\\]|\\.)*)\'|`([^`]*)`)'
    r'(?=\s*[,}\)])')

def _script_string_args(span):
    """Static ``key: "literal"`` pairs inside one ``tools.<Name>(...)`` span."""
    args = {}
    ranges = _string_ranges(span)
    for match in SCRIPT_STRING_ARG.finditer(span):
        # Same guard as `_script_escalation`: a `path:` inside a `cmd:` string is payload
        # text, not an argument. `match.start()` sits on the key's own quote, which is
        # outside every string range.
        if _inside_ranges(match.start(), ranges):
            continue
        key = match.group(1)
        if key in args:
            continue
        quoted, single, backtick = match.groups()[1:]
        if backtick is not None:
            if "${" in backtick or "$(" in backtick:
                continue
            args[key] = backtick
            continue
        raw = quoted if quoted is not None else single
        if raw is None:
            continue
        args[key] = _decode_literal(raw)
    return args


def _custom_call_args(text):
    """Per-inner-call static arguments, parallel to ``_custom_call_commands``."""
    return [_script_string_args(span) for _, span in _custom_call_spans(text)]


def _custom_call_kinds(name, text):
    """`custom_tool_call.input` is a script that calls `tools.<Name>(...)`; the useful tools are the
    inner ones (`exec_command`, `apply_patch`, `SendMessage`), not the wrapper `exec`. A script that
    runs three commands is three calls - counting the wrapper once would understate the work."""
    text = text if isinstance(text, str) else ""
    found = []
    for match, span in _custom_call_spans(text):
        inner = match.group(1)
        arguments = {}
        command = _script_command(span)
        if command:
            arguments["command"] = command
        found.append((inner.lower(), classify_tool(inner, arguments)))
    if not found:
        return [((name or "").lower(), classify_tool(name, {}))]
    return found
