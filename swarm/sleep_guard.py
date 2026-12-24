"""Refuse a `sleep` used as a wait: a long nap or a sleep inside a poll loop.

Why this module exists: pane-handoff-wait.md §1 measured one live session spending 19 `sleep`
calls / 1554 s blind-waiting for peers that had native blocking primitives all along
(`orca orchestration check --wait`, `swarm/wait_for_file.py`, `swarm/wait_pane.py`). The rule
"never a blind sleep" lived only in prose, and prose does not survive a change of model — so the
verdict has to be a function of the command text, exactly like `search_guard.py` does for
recursive searches outside the worktree.

One rule, two shapes: **a `sleep` of 30 s or more is a wait without a deadline owner, and any
`sleep` inside a `while`/`until`/`for` compound command is a poll loop** — the spec declares the
micro-loop a forbidden waiting form regardless of the per-call duration (a loop of 8 s sleeps
reads "slow" as "dead" just the same). Everything else is allowed: short sleeps outside loops
(rate limiting, bounded backoff), the word `sleep` in filenames/arguments/strings, and anything
this parser cannot read — the guard fail-opens rather than guessing.

What this is not: a permission boundary and not a context judge. It cannot tell a handoff wait
from a build script's backoff, so the escape hatch is the runtime hook's `SWARM_SLEEP_GUARD=0`
kill switch (same pattern as `SWARM_SEARCH_GUARD=0`), not a marker inside the command. It runs
nothing and reads no files; it only tokenizes the command text.

Contract: `evaluate()` returns a dict, never raises. The CLI prints that dict as one line of JSON
(always exit 0: a `deny` is a decision, not a failure), or a short human form with `--explain`.
`--cwd` is accepted for hook parity with `search_guard.py` but the verdict does not depend on it.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys

import search_guard as _sg

ALLOW = "allow"
DENY = "deny"

EXIT_OK = 0
EXIT_USAGE = 2

# The repo's documented ban line is `sleep N, N >= 60`; the runtime hook chose 30 s on purpose
# (pane-handoff-wait.md §5 P6) to also catch "quick but useless" wakes. This module is that
# decision table, so the stricter number lives here.
DENY_SECONDS = 30.0

LOOP_KEYWORDS = frozenset({"while", "until", "for", "select"})
LOOP_END = "done"
SHELLS = _sg.SHELLS
# Words that only carry the real command after them: `do sleep 1`, `then sleep 60`, `! sleep 5`,
# `{ sleep 5; }`, `( sleep 60 )`, `coproc sleep 60`. Transparent for command-position purposes.
TRANSPARENT = frozenset({"do", "then", "else", "elif", "{", "(", "!", "coproc"})

_SUFFIX_SECONDS = {"s": 1.0, "m": 60.0, "h": 3600.0, "d": 86400.0}
# One operand is one or more <number><optional suffix> units: `30`, `2m`, `1m30s`, `0.5`.
_UNIT = re.compile(r"(\d+(?:\.\d+)?)([smhd]?)")
_OPERAND_FULL = re.compile(r"(?:\d+(?:\.\d+)?[smhd]?)+")

# --- command-text preprocessing ---------------------------------------------
# search_guard's lexer keeps `#` as an ordinary character and folds newlines into whitespace.
# Both are fine for its scope rule but wrong here: `# sleep 60` is a comment, and a second line
# is another command. Three passes restore shell-visible structure before tokenizing — comments
# first (a `<<` inside a comment must not open a heredoc), then heredoc bodies (their text is
# data, not commands), then newlines as segment separators.

_COMMENT_END = " \t\r\n;&|(){}<>`"
_REDIR_ANY = re.compile(r"[<>]")
_REDIR_BARE = re.compile(r"^\d*[<>]{1,3}&?$")


def _strip_comments(text):
    """Remove unquoted `# …` through end of line; quotes, escapes and newlines survive."""
    out = []
    quote = None
    escaped = False
    index = 0
    while index < len(text):
        ch = text[index]
        if escaped:
            out.append(ch)
            escaped = False
            index += 1
            continue
        if ch == "\\" and quote != "'":
            out.append(ch)
            escaped = True
            index += 1
            continue
        if quote == "'":
            out.append(ch)
            if ch == "'":
                quote = None
            index += 1
            continue
        if quote == '"':
            out.append(ch)
            if ch == '"':
                quote = None
            index += 1
            continue
        if ch in "'\"":
            quote = ch
            out.append(ch)
            index += 1
            continue
        if ch == "#" and (not out or out[-1] in _COMMENT_END):
            while index < len(text) and text[index] != "\n":
                index += 1
            continue
        out.append(ch)
        index += 1
    return "".join(out)


def _heredoc_delimiters(line):
    """(delimiter, strip_tabs) pairs opened by `<<`/`<<-` on one line, quote-aware."""
    found = []
    quote = None
    escaped = False
    index = 0
    while index < len(line):
        ch = line[index]
        if escaped:
            escaped = False
            index += 1
            continue
        if ch == "\\" and quote != "'":
            escaped = True
            index += 1
            continue
        if quote:
            if ch == quote:
                quote = None
            index += 1
            continue
        if ch in "'\"":
            quote = ch
            index += 1
            continue
        if ch == "<" and line[index:index + 2] == "<<" \
                and not line.startswith("<<<", index) and not line.startswith("<<&", index):
            cursor = index + 2
            tabs = line[cursor:cursor + 1] == "-"
            if tabs:
                cursor += 1
            while cursor < len(line) and line[cursor] in " \t":
                cursor += 1
            word_quote = line[cursor:cursor + 1]
            if word_quote in "'\"":
                cursor += 1
            start = cursor
            while cursor < len(line) and (line[cursor].isalnum() or line[cursor] == "_"):
                cursor += 1
            delimiter = line[start:cursor]
            if word_quote in "'\"":
                if line[cursor:cursor + 1] != word_quote:
                    index += 1
                    continue
                cursor += 1
            after = line[cursor:cursor + 1]
            valid = bool(delimiter) \
                and (delimiter[:1].isalpha() or delimiter[:1] == "_") \
                and (cursor == len(line) or after in " \t;&|#\r")
            if valid:
                found.append((delimiter, tabs))
                index = cursor
                continue
        index += 1
    return found


def _strip_heredocs(text):
    """Drop heredoc bodies: their lines are data for the command, never commands themselves."""
    lines = text.split("\n")
    out = []
    pending = []
    for line in lines:
        if pending:
            delimiter, tabs = pending[0]
            body = line.lstrip("\t") if tabs else line
            if body == delimiter:
                pending.pop(0)
            continue
        out.append(line)
        pending.extend(_heredoc_delimiters(line))
    return "\n".join(out)


def _join_lines(text):
    """`\\`-continuations vanish; every other newline is a command separator (`;`)."""
    text = text.replace("\\\r\n", " ").replace("\\\n", " ")
    return re.sub(r"\r\n|\r|\n", "; ", text)


def _prepare(command):
    return _join_lines(_strip_heredocs(_strip_comments(command)))


def _split_redir(token):
    """(operand text or None, skip_next) — a shell redirection is never a sleep operand.

    `>`/`<` are ordinary word characters to the lexer, so they arrive glued to neighbours:
    `>/dev/null`, `2>err`, `60>f` (an fd number, not an operand — the shell agrees), `60s>f`
    (a suffixed operand with a glued redirect). A bare operator (`>`, `2>`, `<<<`) also swallows
    the next argv word as its target.
    """
    if not _REDIR_ANY.search(token):
        return token, False
    if _REDIR_BARE.match(token):
        return None, True
    cut = min(position for position in
              (token.find("<"), token.find(">")) if position != -1)
    prefix, rest = token[:cut], token[cut:]
    if not prefix:
        return None, False
    if re.fullmatch(r"\d+", prefix):
        return None, bool(_REDIR_BARE.match(rest))
    if _OPERAND_FULL.fullmatch(prefix):
        return prefix, False
    return token, False


def _sleep_seconds(args):
    """Total slept seconds for one `sleep` argv tail, or None when it cannot be proven.

    GNU sleep sums its operands, so `sleep 1m 30s` is 90 s. `--` ends option parsing;
    `--help`/`--version` never sleep at all. Any operand that does not parse makes the whole
    duration unknown, and unknown fails open.
    """
    operands = []
    options_done = False
    skip_next = False
    for token in args:
        if skip_next:
            skip_next = False
            continue
        operand, skip_next = _split_redir(token)
        if operand is None:
            continue
        token = operand
        if not options_done and token == "--":
            options_done = True
            continue
        if not options_done and token.startswith("-") and token != "-":
            if token in ("--help", "--version"):
                return 0.0
            return None
        operands.append(token)
    total = 0.0
    for operand in operands:
        if not operand:
            return None
        # Split concatenated units (`1m30s`) by scanning; a bare number is the degenerate case.
        position = 0
        while position < len(operand):
            match = _UNIT.match(operand, position)
            if match is None:
                return None
            total += float(match.group(1)) * _SUFFIX_SECONDS.get(match.group(2) or "s", 1.0)
            position = match.end()
    return total


def _suggestions():
    return [
        'orca orchestration check --wait --types "worker_done,escalation,question" '
        "--timeout-ms 300000 --json   # T1: a peer agent's mailbox",
        "python3 swarm/wait_for_file.py --path <published.json> --timeout-ms 300000   # T2: a "
        "file another process publishes",
        "python3 swarm/wait_pane.py --terminal <peer> --turn-evidence send.json "
        "--idle-timeout 300   # T3: a peer pane's turn boundary (needs --wait-submit receipt)",
        "orca terminal wait --for exit|tui-idle --timeout-ms 300000   # a local process or a "
        "pane idle boundary",
    ]


def _refuse(reason, subject):
    return {"decision": DENY,
            "tool": "sleep",
            "subject": subject,
            "reason": reason,
            "suggestions": _suggestions()}


def _judge_simple(tokens, in_loop):
    """Verdict for one simple command's token list, or None when it is not a sleep."""
    index = _sg._command_index(tokens)
    if index is None:
        return None
    word = _sg._basename(tokens[index])
    if word in TRANSPARENT:
        return _judge_simple(tokens[index + 1:], in_loop)
    if word != "sleep":
        return None
    # A subshell's closing `)` rides in the same segment (`( sleep 60 )`); it is not an operand.
    args = [token for token in tokens[index + 1:] if token not in (")", "}", "]")]
    seconds = _sleep_seconds(args)
    subject = " ".join(tokens[index:])
    if seconds is None:
        return None
    if in_loop:
        return _refuse(f"`sleep` inside a while/until/for loop is a poll, not a wait "
                       f"({subject})", subject)
    if seconds >= DENY_SECONDS:
        return _refuse(f"`sleep {seconds:g}` is a blind wait of {seconds:g}s with no deadline "
                       f"owner ({subject})", subject)
    return None


def _judge_segment(tokens, in_loop):
    """(verdict, loop_delta): verdict for the segment, and how its keywords change loop depth."""
    index = _sg._command_index(tokens)
    if index is None:
        return None, 0
    word = _sg._basename(tokens[index])
    rest = tokens[index + 1:]
    if word in TRANSPARENT:
        # `do sleep 1`, `then while …`, `( sleep 60 )`: the carried command is judged afresh,
        # including whether it opens a loop (`then while y; do …`).
        return _judge_segment(rest, in_loop)
    if word in SHELLS:
        for position, token in enumerate(rest):
            if token.startswith("-") and "c" in token[1:] and position + 1 < len(rest):
                verdict = _evaluate(_prepare(" ".join(rest[position + 1:])),
                                    in_loop=in_loop)
                if verdict["decision"] == DENY:
                    return verdict, 0
                break
        return None, 0
    if word in LOOP_KEYWORDS:
        # The loop keyword itself opens the compound; its condition is judged as a command
        # (`while sleep 5; do` still sleeps). `for i in ...` has no command after the keyword.
        delta = 1
        if word in ("for", "select"):
            return None, delta
        verdict = _judge_simple(rest, in_loop=True)
        return (verdict, delta) if verdict is not None else (None, delta)
    if word == LOOP_END:
        return None, -1
    verdict = _judge_simple(tokens, in_loop)
    return (verdict, 0) if verdict is not None else (None, 0)


def _evaluate(command, in_loop=False):
    tokens = _sg._tokenize(command)
    loop_depth = 1 if in_loop else 0
    for segment in _sg._segments(tokens):
        verdict, delta = _judge_segment(segment, loop_depth > 0)
        if verdict is not None:
            return verdict
        loop_depth = max(0, loop_depth + delta)
    return {"decision": ALLOW}


def evaluate(command, cwd=None, _depth=0, _in_loop=False):
    """The decision for one shell command line: `{"decision": "allow"|"deny", ...}`.

    Never raises and never runs the command. `cwd` is accepted for parity with the search-guard
    hook contract; the verdict is a function of the command text alone. Command substitutions
    (`$(...)`, backticks) are judged recursively, like `search_guard.evaluate`. `_in_loop` is
    the loop context a `bash -c` body inherits; it is deliberately not the substitution depth.
    """
    try:
        text = _prepare(command)
        verdict = _evaluate(text, in_loop=_in_loop)
        if verdict["decision"] == DENY or _depth >= _sg.MAX_SUBSTITUTION_DEPTH:
            return verdict
        for script in _sg._substitutions(text):
            inner = evaluate(script, cwd, _depth + 1, _in_loop)
            if inner["decision"] == DENY:
                return inner
        return verdict
    except Exception as error:  # fail-open: an unreadable command is not evidence of a bad one
        return {"decision": ALLOW, "error": f"{type(error).__name__}: {error}"}


def explain(verdict):
    """The refusal as a reason plus the allowed waiting forms."""
    if verdict["decision"] == ALLOW:
        return "allowed"
    lines = [f"refused: {verdict['reason']}", "use one of the blocking waits instead:"]
    lines.extend(f"  {line}" for line in verdict["suggestions"])
    return "\n".join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Decide whether a shell command uses `sleep` as a wait.")
    parser.add_argument("--cwd", default=os.getcwd(),
                        help="accepted for hook parity; the verdict does not depend on it")
    parser.add_argument("--command", default=None, help="command text (default: stdin)")
    parser.add_argument("--explain", action="store_true", help="human form instead of JSON")
    args = parser.parse_args(argv)
    command = args.command if args.command is not None else sys.stdin.read()
    if not command.strip():
        parser.error("no command text: pass --command or write it on stdin")
    verdict = evaluate(command, args.cwd)
    print(explain(verdict) if args.explain else json.dumps(verdict, ensure_ascii=False))
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
