"""Refuse a `sleep` used as a wait: a long single sleep, or any sleep inside a shell loop.

Why this module exists: sessions waiting on another agent kept turning "wait for the peer" into
`sleep 60` / `sleep 120` plus a re-check, or a `while ...; do ... sleep ...; done` micro-loop.
One measured pane spent 19 calls / 1554 s blind-waiting inside a single session, and each wake
made the model re-derive what it was waiting for. The repository already owns blocking wait
primitives (`orca orchestration check --wait`, `orca terminal wait --for tui-idle`,
`wait_for_file.py`); discipline written in a brief does not survive a change of model, so the
verdict has to be a function of the command text — the same argument as `search_guard.py`.

Two shapes are refused:

- a standalone `sleep` whose total duration reaches `SLEEP_THRESHOLD_SECONDS` (30 s), which is
  the stricter runtime choice already recorded in the pane-handoff-wait design (the document
  policy line is `N >= 60`; the guard takes 30 so a merely "quick" wake-up is counted too);
- any `sleep` that runs inside a `while` / `until` / `for` loop on the same command line,
  whatever the single duration — a loop of 8 s sleeps reads "slow" as "dead" just the same,
  and the loop condition itself (`while sleep 5; do ...`) is inside the loop too.

What this is not: a permission boundary, and not a ban on sleeping. Short sleeps (`sleep 2`,
`sleep 0.5`), `sleep` appearing as text inside quotes or arguments, comments, and commands
that merely contain the word are all allowed; an unparseable command fails open. A caller (an
agent-runtime hook) may ignore the answer. It runs nothing and inspects no process state.

Known limit, stated rather than papered over: the tokenizer is `search_guard`'s, so `(`/`)` are
ordinary words. Command positions *inside* one `;`-separated segment are recovered for the
shapes that produce them — subshell `( sleep 60 )`, `case` branches (`pat) sleep 60;;`), loop
conditions and `bash -c`/`sh -c` wrappers — but an exotic nesting the scan does not recognise
fails open like everything else unparseable.

Contract: `evaluate()` returns a dict, never raises. The CLI prints that dict as one line of
JSON (always exit 0: a `deny` is a decision, not a failure), or a short human form with
`--explain`.
"""

from __future__ import annotations

import argparse
import json
import re
import sys

import search_guard as guard

ALLOW = "allow"
DENY = "deny"

EXIT_OK = 0
EXIT_USAGE = 2

# The runtime threshold is stricter than the documented `N >= 60` policy line on purpose: see
# the module docstring and docs/design/pane-handoff-wait.md §P6.
SLEEP_THRESHOLD_SECONDS = 30

# Shell reserved words that may precede the real command inside one `;`-separated segment
# (`do sleep 5`, `then sleep 60`, `{ sleep 5; }`). Loop openers/closers are handled separately.
SHELL_KEYWORDS = frozenset({"do", "then", "else", "elif", "{", "}", "!"})
LOOP_OPENERS = frozenset({"while", "until", "for"})
LOOP_CLOSE = "done"

DURATION = re.compile(r"^(\d+(?:\.\d+)?|\.\d+)([smhd]?)$", re.IGNORECASE)
SUFFIX_SECONDS = {"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400}
INFINITE = frozenset({"inf", "infinity"})
REPORT_ONLY = frozenset({"--help", "--version"})

# `sleep` arguments end where the command's own syntax resumes: a comment, a redirection (the
# `|&;` tokenizer leaves `>`/`<` glued, e.g. `2>`, `>/dev/null`, `60>`), or a shell keyword
# that closes the argument list (`;;` ends a case branch, `)` a subshell). Valid durations
# never contain any of these, so truncating cannot hide a real duration.
ARG_STOP_WORDS = frozenset({";;", ")", "}", "done", "esac", "then", "do", "else", "elif"})

# Words before which a bare `sleep`/loop token is a command, not an argument — used only for
# the intra-segment scan (`while sleep 5`, `pat) sleep 60`, `( sleep 60 )`). `in` is absent on
# purpose: `for i in sleep 5` lists words, it does not run `sleep`.
RAW_PRECEDERS = frozenset({"(", "{"})
WORD_PRECEDERS = frozenset({"while", "until", "for", "do", "then", "else", "elif", "!"})


def _bare(word):
    """Command word with subshell/brace glue stripped: `(sleep`, `{sleep` still name `sleep`."""
    return guard._basename(word).lstrip("({")


def _command_word(tokens):
    """(index, word) of the word that would execute, skipping shell keywords.

    `guard._command_index` resolves `VAR=value` prefixes and carrying wrappers, but it stops at
    the first plain word — which inside a loop body is `do`/`then`/`{`. Skipping those and
    re-running lets `do sudo sleep 5` still reach `sleep`.
    """
    offset = 0
    while offset < len(tokens):
        index = guard._command_index(tokens[offset:])
        if index is None:
            return None, None
        position = offset + index
        word = _bare(tokens[position])
        if word in SHELL_KEYWORDS:
            offset = position + 1
            continue
        return position, word
    return None, None


def _sleep_args(tokens, start):
    """The argument tokens of a `sleep` at `start`, cut where shell syntax resumes.

    A token containing `<` or `>` is a redirection: `2>`/`>file` end the list, while a glued
    duration like `60>` still contributes its `60`. A single leading digit before `>` is an
    fd (`2>`), not a duration.
    """
    args = []
    for token in tokens[start:]:
        if token == "#" or token in ARG_STOP_WORDS:
            break
        marks = [p for p in (token.find(">"), token.find("<")) if p != -1]
        if marks:
            head = token[:min(marks)]
            if head and not (head.isdigit() and len(head) == 1):
                args.append(head)
            break
        args.append(token)
    return args


def _sleep_seconds(args):
    """Total seconds for `sleep <args>`, `inf` for an infinite sleep, or None when unsure.

    GNU sleep sums its arguments and accepts an `smhd` suffix per argument; anything that does
    not parse confidently is None, and None means allow — a guard that guesses blocks work.
    A trailing `)` is glue from an unspaced subshell (`sleep 60)`), never part of a duration.
    """
    if any(arg in REPORT_ONLY for arg in args):
        return 0.0
    positional = []
    for arg in args:
        arg = arg.rstrip(")")
        if arg == "--":
            continue
        if arg.startswith("-"):
            return None
        if arg.lower() in INFINITE:
            return float("inf")
        match = DURATION.match(arg)
        if match is None:
            return None
        positional.append(float(match.group(1)) * SUFFIX_SECONDS[match.group(2).lower()])
    if not positional:
        return 0.0
    return sum(positional)


def _command_positions(tokens):
    """Every (index, word) in the segment that could start a command, in index order.

    The primary position comes from `_command_word` (prefixes, wrappers, keywords). The rest
    exist only where `;|&` splitting cannot reach: after a `case` pattern (`pat) sleep 60`),
    after `(`/`{`, and after a loop opener or body keyword (`while sleep 5`). Anything else —
    `sleep` as an argument, inside quotes, in a comment — is not a position.
    """
    positions = []
    primary = _command_word(tokens)
    if primary[0] is not None:
        positions.append(primary)
    seen = {primary[0]}
    for index in range(len(tokens)):
        if index in seen:
            continue
        word = _bare(tokens[index])
        if word != "sleep" and word not in LOOP_OPENERS and word != LOOP_CLOSE:
            continue
        if index == 0:
            continue
        previous = tokens[index - 1]
        if (previous.endswith(")") or previous in RAW_PRECEDERS
                or _bare(previous) in WORD_PRECEDERS):
            positions.append((index, word))
            seen.add(index)
    return sorted(positions)


def _suggestions():
    return [
        'orca orchestration check --wait --types "worker_done,escalation,question" '
        "--timeout-ms 300000 --json",
        "orca terminal wait --terminal <handle> --for tui-idle --timeout-ms 300000 --json",
        "python3 swarm/wait_for_file.py --path <published-file> --timeout-ms 300000 --json",
    ]


def _refuse(kind, detail):
    return {"decision": DENY,
            "tool": "sleep",
            "match": {"kind": kind, **detail},
            "reason": _reason(kind, detail),
            "suggestions": _suggestions()}


def _reason(kind, detail):
    if kind == "sleep_loop":
        return ("a `sleep` inside a while/until/for loop is a polling loop, not a wait: "
                "each wake re-derives what it was waiting for")
    return (f"`sleep` for {detail.get('seconds')}s blocks one call; waiting belongs in a "
            "blocking primitive (`orca orchestration check --wait`, `orca terminal wait`, "
            "`wait_for_file.py`), not a timer")


def _shell_script(tokens, index):
    """The script text of `bash -c '<script>'` / `sh -c` / `zsh -lc`, or None."""
    rest = tokens[index + 1:]
    for position, token in enumerate(rest):
        if token.startswith("-") and "c" in token[1:] and position + 1 < len(rest):
            return " ".join(rest[position + 1:])
    return None


def _judge_positions(tokens, positions, loop_depth, _depth):
    """Verdict for one segment's command positions, plus the loop depth it leaves behind."""
    for index, word in positions:
        if word in LOOP_OPENERS:
            loop_depth += 1
            continue
        if word == LOOP_CLOSE:
            loop_depth = max(0, loop_depth - 1)
            continue
        if word in guard.SHELLS:
            script = _shell_script(tokens, index)
            if script is not None:
                inner = evaluate(script, _depth + 1)
                if inner["decision"] == DENY:
                    return inner, loop_depth
            continue
        if word != "sleep":
            continue
        seconds = _sleep_seconds(_sleep_args(tokens, index + 1))
        if loop_depth > 0 and seconds != 0.0:
            return _refuse("sleep_loop", {}), loop_depth
        if seconds == float("inf"):
            return _refuse("long_sleep", {"seconds": "inf"}), loop_depth
        if seconds is not None and seconds >= SLEEP_THRESHOLD_SECONDS:
            return _refuse("long_sleep", {"seconds": seconds}), loop_depth
    return None, loop_depth


def _evaluate(command, _depth=0):
    tokens = guard._tokenize(command)
    loop_depth = 0
    for segment in guard._segments(tokens):
        verdict, loop_depth = _judge_positions(
            segment, _command_positions(segment), loop_depth, _depth)
        if verdict is not None:
            return verdict
    return {"decision": ALLOW}


def evaluate(command, _depth=0):
    """The decision for one shell command line: `{"decision": "allow"|"deny", ...}`.

    Never raises and never runs the command. The verdict is a pure function of the command
    text; `sleep` duration parsing that cannot be resolved confidently fails open.
    """
    try:
        verdict = _evaluate(command, _depth)
        if verdict["decision"] == DENY or _depth >= guard.MAX_SUBSTITUTION_DEPTH:
            return verdict
        for script in guard._substitutions(command):
            inner = evaluate(script, _depth + 1)
            if inner["decision"] == DENY:
                return inner
        return verdict
    except Exception as error:  # fail-open: an unreadable command is not evidence of a bad one
        return {"decision": ALLOW, "error": f"{type(error).__name__}: {error}"}


def explain(verdict):
    """The refusal as three sentences a reader can act on."""
    if verdict["decision"] == ALLOW:
        return "allowed"
    lines = [f"refused: {verdict['reason']}", "use one of:"]
    lines.extend(f"  {line}" for line in verdict["suggestions"])
    return "\n".join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Decide whether a shell command uses `sleep` as a wait.")
    parser.add_argument("--command", default=None, help="command text (default: stdin)")
    parser.add_argument("--explain", action="store_true", help="human form instead of JSON")
    args = parser.parse_args(argv)
    command = args.command if args.command is not None else sys.stdin.read()
    if not command.strip():
        parser.error("no command text: pass --command or write it on stdin")
    verdict = evaluate(command)
    print(explain(verdict) if args.explain else json.dumps(verdict, ensure_ascii=False))
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
