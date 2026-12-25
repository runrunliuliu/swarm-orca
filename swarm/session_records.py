"""Primitives shared by every transcript adapter: safe reads, digests, timestamps, tool verdicts.

These are the pieces where a mistake is silent - a followed symlink, a millisecond epoch read as
seconds, `Exit code 1` missed because the pattern was lowercase - so they live in one small module
with their own tests instead of inside a 1200-line extractor.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
from datetime import datetime, timezone


def _read_lines(path):
    """Read a regular file line by line with O_NOFOLLOW|O_NONBLOCK; refuse anything else."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("not a regular file")
        data = source.read()
    return data.splitlines()


def file_sha256(path):
    digest = hashlib.sha256()
    for line in _read_lines(path):
        digest.update(line)
        digest.update(b"\n")
    return digest.hexdigest()


def prefix_sha256(path, line_count):
    digest = hashlib.sha256()
    for index, line in enumerate(_read_lines(path), 1):
        if index > line_count:
            break
        digest.update(line)
        digest.update(b"\n")
    return digest.hexdigest()

def _iso(value):
    """Normalise a timestamp, or None. Epoch values may be seconds or milliseconds; a bad value is
    None (the caller reports a gap) rather than an exception that would drop the whole session."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        if value != value or value <= 0:  # NaN or non-positive
            return None
        seconds = value / 1000.0 if value >= 1e11 else float(value)
        try:
            return datetime.fromtimestamp(seconds, tz=timezone.utc).isoformat().replace("+00:00", "Z")
        except (OverflowError, OSError, ValueError):
            return None
    text = str(value).strip()
    if not text:
        return None
    candidate = text[:-1] + "+00:00" if text.endswith("Z") else text
    try:
        return datetime.fromisoformat(candidate).astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    except ValueError:
        return None


def _seconds(later, earlier):
    if not later or not earlier:
        return None
    try:
        left = datetime.fromisoformat(later.replace("Z", "+00:00"))
        right = datetime.fromisoformat(earlier.replace("Z", "+00:00"))
    except ValueError:
        return None
    return round((left - right).total_seconds(), 3)

def _as_dict(value):
    return value if isinstance(value, dict) else {}


def _json_arg(value):
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except (ValueError, TypeError):
            return {}
        return parsed if isinstance(parsed, dict) else {}
    return value if isinstance(value, dict) else {}

def _exit_code(text):
    """Process exit code out of a tool output, or None when the output does not state one."""
    if not isinstance(text, str):
        return None
    match = re.search(r'(?i)(?:process exited with code|exited with code|exit\s*code\s*:?|exit=|"exit_code"\s*:)\s*(-?\d+)', text)
    if match:
        return int(match.group(1))
    return None


def _user_text(text):
    return text if isinstance(text, str) else ""

def _content_parts(content):
    if isinstance(content, list):
        return [part for part in content if isinstance(part, dict)]
    return []


def _content_texts(content):
    if isinstance(content, str):
        return [content]
    return [part.get("text", "") for part in _content_parts(content) if isinstance(part.get("text"), str)]


def _bytes(path):
    try:
        return os.stat(path, follow_symlinks=False).st_size
    except OSError:
        return None


def _sorted_counts(counts):
    return {key: counts[key] for key in sorted(counts)}


# --- output markers ----------------------------------------------------------------------
# Diagnostics that a tool *printed*, collected at parse time because the output text is discarded
# afterwards. Each entry names the slicer rule it feeds, so the rule never searches prose for its own
# trigger.
#
# Two provenances, and the difference matters: `tui_turn_end_observation_timeout` and the gate codes
# are strings this repository produces, so a rename here breaks a test in this repository. The
# search-scope refusal is printed by the agent-runtime hook, which is not in this checkout - if it is
# reworded, `search_guard_refused` goes blind and nothing here fails. Say that in the report rather
# than treating an empty section as "nothing was refused".
OUTPUT_MARKERS = (
    ("search_guard_refused", "Refused by the search-scope gate"),
    ("observation_timeout", "tui_turn_end_observation_timeout"),
    ("observation_timeout", "ObservationBusy"),
    ("protocol_gate_bounce", "file_pin_changed"),
    ("protocol_gate_bounce", "agent_not_started"),
    ("protocol_gate_bounce", "launch_unconfirmed"),
)


#: JSON fields a gate or budget writes its code into. `status` is there because the control plane
#: reports some refusals that way; `= "file_pin_changed"` is deliberately *not* matched, because that
#: is the shape of a source line doing the assignment, not of a diagnostic.
MARKER_FIELDS = ("code", "error", "reason", "status")
#: A class name ending in one of these, followed by its message: `ValueError: file_pin_changed`,
#: `swarm.observation_budget.ObservationBusy: busy`, `ObservationTimeout: tui_turn_end_...`.
MARKER_CLASS = re.compile(r"[A-Za-z_][A-Za-z0-9_]*(?:Error|Exception|Timeout|Busy|Changed|Stalled)"
                          r"\b\s*:")


def output_markers(text, line, ok=None):
    """Marker hits in one tool output, de-duplicated per (rule, marker).

    Two rules keep this from flagging prose, and both were forced by real transcripts rather than
    imagined: a session that greps this repository prints `file_pin_changed` from a source line, from
    a worktree directory name (`bug-launch-...-launch_unconfirmed-shell`) and from an issue body, and
    the first version reported all three as gate bounces.

    * The call must not have succeeded. `ok is True` means the tool reported success, so a code in
      its output is something it printed *about* the text, not a bounce of that call.
    * The marker must sit in a diagnostic-shaped line: `<Field>": "<marker>` (a gate's JSON), a class
      name followed by its message, or the marker starting a line and followed by `:`. A bare
      substring is not enough, and a source line assigning the value is not a diagnostic.

    Neither test decides whether the diagnostic is genuine - the pointer keeps the call's own name
    and command so the reviewer opens the slice.
    """
    if ok is True:
        return []
    if isinstance(text, list):
        text = "\n".join(part for part in text if isinstance(part, str))
    if not isinstance(text, str) or not text:
        return []
    lines = text.splitlines()
    found = []
    for rule, marker in OUTPUT_MARKERS:
        if not any(marker in candidate and _marker_shape(marker, candidate) for candidate in lines):
            continue
        if (rule, marker) not in {(item["rule"], item["marker"]) for item in found}:
            found.append({"rule": rule, "marker": marker, "line": line})
    return found


def _marker_shape(marker, text):
    """Is this line a diagnostic that carries `marker`, rather than prose quoting it?"""
    if re.match(re.escape(marker) + r"\s*:", text.strip()):
        return True
    fields = "|".join(MARKER_FIELDS)
    if re.search(r'["\'](?:%s)["\']\s*:\s*["\']?%s' % (fields, re.escape(marker)), text):
        return True
    return bool(MARKER_CLASS.search(text)) and marker in text


#: Injected harness background that can precede the real task in a user turn:
#: Codex-style AGENTS.md instructions plus XML-ish environment/instruction
#: blocks. These carry repository prose (e.g. skill paths) and must be removed
#: before any entry-marker or length judgement.
_CODEX_AGENTS_BLOCK = re.compile(
    r"(?ims)^[ \t]*#\s*AGENTS\.md instructions[^\n]*.*?</INSTRUCTIONS>")
_INJECTED_CONTEXT_BLOCK = re.compile(
    r"(?is)<(?:INSTRUCTIONS|environment_context|environment|env"
    r"|user_instructions|system-instructions)\b[^>]*>.*?</(?:INSTRUCTIONS"
    r"|environment_context|environment|env|user_instructions"
    r"|system-instructions)>")


def isolate_entry_text(text):
    """Actual user entry with injected harness background removed.

    Strips Codex AGENTS.md instruction wrappers (through their closing
    ``</INSTRUCTIONS>``) and standalone environment/instruction context
    blocks, then trims outer whitespace. Unrelated text is left intact.
    """
    if not isinstance(text, str) or not text:
        return ""
    cleaned = _CODEX_AGENTS_BLOCK.sub("\n", text)
    cleaned = _INJECTED_CONTEXT_BLOCK.sub(" ", cleaned)
    return cleaned.strip()


def entry_text_from_texts(texts):
    """First user-message text that still has content after background isolation."""
    parts = [part for part in texts if isinstance(part, str) and part]
    if not parts:
        return ""
    return isolate_entry_text(" ".join(parts))
